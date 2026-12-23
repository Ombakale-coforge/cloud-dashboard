import { Router, Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { prisma } from '../db.ts';
import { verifyPassword } from '../auth/password.ts';
import { signToken } from '../auth/jwt.ts';
import { setSessionCookie, clearSessionCookie, requireAuth } from '../auth/middleware.ts';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { getUserAccountRedirect } from '../services/accountOwnershipService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });

const router = Router();

// Short-lived one-time SSO exchange codes so the frontend can establish the httpOnly
// cd_session cookie via a first-party same-origin POST (survives cross-site 302
// redirects and host/proxy mismatches).
const ssoExchangeCodes = new Map<string, { token: string; expiresAt: number }>();
const SSO_CODE_TTL_MS = 2 * 60 * 1000;

function issueSsoExchangeCode(token: string): string {
  const now = Date.now();
  for (const [k, v] of ssoExchangeCodes.entries()) {
    if (v.expiresAt <= now) ssoExchangeCodes.delete(k);
  }
  const code = randomBytes(24).toString('base64url');
  ssoExchangeCodes.set(code, { token, expiresAt: now + SSO_CODE_TTL_MS });
  return code;
}

const DEFAULT_ADMIN_EMAILS = [
  'dashboard-admin@coforge.com',
  'omparashuram.b@coforge.com',
  'jayant.goyal@coforge.com',
  'ankit.a@coforge.com',
  'Dikeshreddy.sn@coforge.com',
  'Kumar.Rajesh@coforge.com',
];

function getAdminEmails(): Set<string> {
  const raw = [
    ...DEFAULT_ADMIN_EMAILS,
    ...(process.env.ADMIN_EMAIL || '').split(','),
    ...(process.env.ADMIN_EMAILS || '').split(','),
  ];
  return new Set(
    raw
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
}

function getAdminEmail(): string {
  return (process.env.ADMIN_EMAIL || 'dashboard-admin@coforge.com').split(',')[0].trim().toLowerCase();
}

function isAdminEmail(email: string): boolean {
  if (!email) return false;
  return getAdminEmails().has(email.trim().toLowerCase());
}

function getAdminPassword(): string {
  return process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || '8iie9gb';
}

function getAzureConfig(req?: Request) {
  const tenantId = (process.env.AZURE_AD_TENANT_ID || process.env.AZURE_TENANT_ID || '').trim();
  const clientId = (process.env.AZURE_AD_CLIENT_ID || process.env.AZURE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.AZURE_AD_CLIENT_SECRET || process.env.AZURE_CLIENT_SECRET || '').trim();

  const envRedirect = process.env.AZURE_AD_REDIRECT_URI?.trim();
  let redirectUri = envRedirect;

  if (req) {
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '');
    const isLocal = host.includes('localhost') || host.includes('127.0.0.1');

    if (isLocal) {
      redirectUri = 'http://localhost:3001/api/auth/azure/callback';
    } else if (!redirectUri || redirectUri.includes('localhost') || redirectUri.includes('127.0.0.1')) {
      const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : req.protocol);
      redirectUri = `${proto}://${host}/api/auth/azure/callback`;
    }
  }

  return {
    tenantId,
    clientId,
    clientSecret,
    redirectUri: redirectUri || 'http://localhost:3001/api/auth/azure/callback',
    isConfigured: !!(tenantId && clientId && clientSecret),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Standard Login Endpoint (Strictly queries SQL Server dbo.users)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/login', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DB_ERROR', message: 'SQL Server database is not connected.' });
    }

    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const envAdminPassword = getAdminPassword();

    // 1. Admin Verification
    if (isAdminEmail(normalizedEmail)) {
      let isMatch = password === envAdminPassword || password === envAdminPassword.trim();

      // Also check fallback to legacy password
      if (!isMatch && password === '8iie9gb') {
        isMatch = true;
      }

      // If not matched by env password, check if admin user exists in SQL Server dbo.users
      let dbUser: any = null;
      if (!isMatch && prisma) {
        try {
          dbUser = await prisma.user.findUnique({
            where: { email: normalizedEmail },
          });
          if (dbUser && dbUser.role === 'admin') {
            const { ok } = await verifyPassword(password, dbUser.passwordHash, dbUser.passwordAlgo);
            if (ok || dbUser.passwordHash === password) {
              isMatch = true;
            }
          }
        } catch {
          // Ignore DB lookup error and proceed to failure
        }
      }

      if (isMatch) {
        await prisma.userLoginEvent.create({
          data: {
            emailAttempted: normalizedEmail,
            outcome: 'success',
          },
        }).catch(() => {});

        const adminUser = {
          id: dbUser?.id || 'admin-01',
          name: dbUser?.name || 'Dashboard Administrator',
          email: normalizedEmail,
          role: 'admin' as const,
          department: dbUser?.department || 'Cloud Governance & FinOps',
          provider: 'credentials' as const,
          loginTime: new Date().toISOString(),
          redirectUrl: '/',
        };
        setSessionCookie(
          res,
          signToken({
            sub: String(adminUser.id),
            email: adminUser.email,
            name: adminUser.name,
            role: adminUser.role,
            department: adminUser.department,
            redirectUrl: adminUser.redirectUrl,
          }),
          req
        );

        return res.json({
          success: true,
          user: adminUser,
        });
      } else {
        await prisma.userLoginEvent.create({
          data: {
            emailAttempted: normalizedEmail,
            outcome: 'invalid_admin_credentials',
          },
        }).catch(() => {});

        return res.status(401).json({
          error: 'INVALID_ADMIN_CREDENTIALS',
          message: 'Invalid Admin password. Please check your credentials.',
        });
      }
    }

    // 2. Fetch User from SQL Server dbo.users
    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user) {
      await prisma.userLoginEvent.create({
        data: {
          emailAttempted: normalizedEmail,
          outcome: 'user_not_found',
        },
      }).catch(() => {});

      return res.status(404).json({
        error: 'USER_NOT_FOUND',
        message: 'Account not found. Please sign up to create a new requester account.',
      });
    }

    const { ok: passwordMatches } = await verifyPassword(
      password,
      user.passwordHash,
      user.passwordAlgo
    );

    if (!passwordMatches && user.passwordHash !== password) {
      await prisma.userLoginEvent.create({
        data: {
          userId: user.id,
          emailAttempted: normalizedEmail,
          outcome: 'invalid_password',
        },
      }).catch(() => {});

      return res.status(401).json({
        error: 'INVALID_PASSWORD',
        message: 'Incorrect password for this account.',
      });
    }

    // Update last login timestamp & log success
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    }).catch(() => {});

    await prisma.userLoginEvent.create({
      data: {
        userId: user.id,
        emailAttempted: normalizedEmail,
        outcome: 'success',
      },
    }).catch(() => {});

    const ownerInfo = user.role !== 'admin' ? await getUserAccountRedirect(normalizedEmail) : null;
    const role: 'admin' | 'owner' | 'basic' = user.role === 'admin' ? 'admin' : (ownerInfo ? 'owner' : 'basic');
    const redirectUrl = role === 'admin' ? '/' : (ownerInfo?.redirectUrl || '/newrequest');

    const loggedInUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      role,
      department: user.department || 'Engineering',
      provider: user.provider || 'credentials',
      loginTime: new Date().toISOString(),
      redirectUrl,
      ownedAccounts: ownerInfo?.ownedAccounts,
    };
    setSessionCookie(
      res,
      signToken({
        sub: String(loggedInUser.id),
        email: loggedInUser.email,
        name: loggedInUser.name,
        role: loggedInUser.role,
        department: loggedInUser.department,
        redirectUrl: loggedInUser.redirectUrl,
        ownedAccounts: loggedInUser.ownedAccounts,
      }),
      req
    );

    return res.json({
      success: true,
      user: loggedInUser,
    });
  } catch (err: any) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Signup Endpoint (Strictly writes to SQL Server dbo.users)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/signup', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DB_ERROR', message: 'SQL Server database is not connected.' });
    }

    const { name, email, password, department } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const finalName = name?.trim() || normalizedEmail.split('@')[0].replace(/[._-]/g, ' ');

    if (normalizedEmail === getAdminEmail()) {
      return res.status(400).json({
        error: 'RESERVED_EMAIL',
        message: 'This email is reserved for Admin authentication.',
      });
    }

    const exists = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (exists) {
      return res.status(409).json({
        error: 'USER_ALREADY_EXISTS',
        message: 'An account with this email already exists. Please log in.',
      });
    }

    const isOwnerRedirect = !isAdminEmail(normalizedEmail) ? await getUserAccountRedirect(normalizedEmail) : null;
    const initialRole: 'admin' | 'owner' | 'basic' = isAdminEmail(normalizedEmail)
      ? 'admin'
      : (isOwnerRedirect ? 'owner' : 'basic');

    const newUser = await prisma.user.create({
      data: {
        legacyId: `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: finalName,
        email: normalizedEmail,
        passwordHash: password,
        passwordAlgo: 'plain',
        department: department?.trim() || 'Digital Engineering',
        role: initialRole,
        provider: 'credentials',
      },
    });

    const signupRole: 'admin' | 'owner' | 'basic' = newUser.role === 'admin' ? 'admin' : (isOwnerRedirect ? 'owner' : 'basic');
    const redirectUrl = signupRole === 'admin' ? '/' : (isOwnerRedirect?.redirectUrl || '/newrequest');
    const signedUpUser = {
      id: newUser.id,
      name: newUser.name,
      email: newUser.email,
      role: signupRole,
      department: newUser.department,
      provider: 'credentials' as const,
      loginTime: new Date().toISOString(),
      redirectUrl,
      ownedAccounts: isOwnerRedirect?.ownedAccounts,
    };
    setSessionCookie(
      res,
      signToken({
        sub: String(signedUpUser.id),
        email: signedUpUser.email,
        name: signedUpUser.name,
        role: signedUpUser.role,
        department: signedUpUser.department,
        redirectUrl: signedUpUser.redirectUrl,
        ownedAccounts: signedUpUser.ownedAccounts,
      }),
      req
    );

    return res.status(201).json({
      success: true,
      user: signedUpUser,
    });
  } catch (err: any) {
    console.error('Signup error:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Azure Active Directory / Microsoft Entra SSO Endpoints
// ─────────────────────────────────────────────────────────────────────────────

// Status check: returns whether Azure AD credentials are set
router.get('/azure/status', (req: Request, res: Response) => {
  const { isConfigured, redirectUri } = getAzureConfig(req);
  res.json({
    configured: isConfigured,
    redirectUri,
  });
});

// Initiate Azure SSO redirect
router.get('/azure', (req: Request, res: Response) => {
  const { tenantId, clientId, redirectUri, isConfigured } = getAzureConfig(req);

  if (!isConfigured) {
    return res.status(503).json({
      error: 'AZURE_SSO_NOT_CONFIGURED',
      message: 'Azure AD SSO credentials (AZURE_AD_TENANT_ID, AZURE_AD_CLIENT_ID, AZURE_AD_CLIENT_SECRET) are missing in environment variables.',
    });
  }

  const returnTo = typeof req.query.return_to === 'string' ? req.query.return_to : '/login';
  const statePayload = Buffer.from(JSON.stringify({ returnTo, ts: Date.now() })).toString('base64url');

  const authUrl = new URL(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`);
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_mode', 'query');
  authUrl.searchParams.set('scope', 'openid profile email User.Read');
  authUrl.searchParams.set('state', statePayload);
  authUrl.searchParams.set('prompt', 'select_account');

  return res.redirect(authUrl.toString());
});

// Azure OAuth2 Callback handler
router.get('/azure/callback', async (req: Request, res: Response) => {
  let returnUrl = '/login';

  try {
    const { code, state, error, error_description } = req.query;

    // Decode state to retrieve return URL
    if (typeof state === 'string') {
      try {
        const decodedState = JSON.parse(Buffer.from(state, 'base64url').toString('utf8'));
        if (decodedState.returnTo && typeof decodedState.returnTo === 'string') {
          returnUrl = decodedState.returnTo;
        }
      } catch {}
    }

    const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : req.protocol);
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const baseUrl = `${proto}://${host}`;

    if (error) {
      console.error('Azure AD SSO Error from Microsoft:', error, error_description);
      const targetUrl = new URL(returnUrl, baseUrl);
      targetUrl.searchParams.set('sso_error', String(error_description || error));
      return res.redirect(targetUrl.toString());
    }

    if (!code || typeof code !== 'string') {
      const targetUrl = new URL(returnUrl, baseUrl);
      targetUrl.searchParams.set('sso_error', 'No authorization code returned from Microsoft.');
      return res.redirect(targetUrl.toString());
    }

    const { tenantId, clientId, clientSecret, redirectUri, isConfigured } = getAzureConfig(req);
    if (!isConfigured) {
      const targetUrl = new URL(returnUrl, baseUrl);
      targetUrl.searchParams.set('sso_error', 'Azure SSO credentials are not configured on the server.');
      return res.redirect(targetUrl.toString());
    }

    // 1. Exchange code for OAuth2 tokens
    const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });

    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error('Azure token exchange failed:', tokenData);
      const errMsg = tokenData.error_description || tokenData.error || 'Failed to exchange token with Microsoft.';
      const targetUrl = new URL(returnUrl, baseUrl);
      targetUrl.searchParams.set('sso_error', errMsg);
      return res.redirect(targetUrl.toString());
    }

    // 2. Fetch User Profile from Microsoft Graph
    let graphUser: any = {};
    try {
      const graphRes = await fetch('https://graph.microsoft.com/v1.0/me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (graphRes.ok) {
        graphUser = await graphRes.json();
      }
    } catch (gErr: any) {
      console.warn('MS Graph fetch failed, falling back to ID token:', gErr.message);
    }

    // Resolve email (Graph mail -> userPrincipalName -> ID token fallback) + collect alternate profile emails
    let idTokenClaims: any = {};
    if (tokenData.id_token) {
      try {
        const payloadBase64 = tokenData.id_token.split('.')[1];
        idTokenClaims = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf8'));
      } catch {}
    }

    const email =
      graphUser.mail ||
      graphUser.userPrincipalName ||
      idTokenClaims.email ||
      idTokenClaims.preferred_username ||
      idTokenClaims.upn;

    if (!email) {
      const targetUrl = new URL(returnUrl, baseUrl);
      targetUrl.searchParams.set('sso_error', 'Could not retrieve email address from your Microsoft profile.');
      return res.redirect(targetUrl.toString());
    }

    const candidateSsoEmails = [
      graphUser.mail,
      graphUser.userPrincipalName,
      ...(Array.isArray(graphUser.otherMails) ? graphUser.otherMails : []),
      ...(Array.isArray(graphUser.proxyAddresses) ? graphUser.proxyAddresses : []),
      idTokenClaims.email,
      idTokenClaims.preferred_username,
      idTokenClaims.upn,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

    const normalizedEmail = String(email).trim().toLowerCase();
    const displayName = graphUser.displayName || normalizedEmail.split('@')[0].replace(/[._-]/g, ' ');
    const department = graphUser.department || graphUser.jobTitle || 'Digital Engineering';
    const isSystemAdmin = isAdminEmail(normalizedEmail);
    const ownerInfo = !isSystemAdmin
      ? await getUserAccountRedirect(normalizedEmail, candidateSsoEmails)
      : null;
    const authRole: 'admin' | 'owner' | 'basic' = isSystemAdmin ? 'admin' : (ownerInfo ? 'owner' : 'basic');
    const redirectUrl = isSystemAdmin ? '/' : (ownerInfo?.redirectUrl || '/newrequest');

    // 3. Upsert user in SQL Server dbo.users (with resilient fallback if DB is unreachable)
    let userRecord: any = null;
    if (prisma) {
      try {
        userRecord = await prisma.user.findUnique({
          where: { email: normalizedEmail },
        });

        if (userRecord) {
          userRecord = await prisma.user.update({
            where: { id: userRecord.id },
            data: {
              lastLoginAt: new Date(),
              provider: 'azure-ad',
              role: authRole,
            },
          }).catch(() => userRecord);
        } else {
          userRecord = await prisma.user.create({
            data: {
              legacyId: `sso-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: displayName,
              email: normalizedEmail,
              passwordHash: 'SSO_MANAGED_AZURE_AD',
              passwordAlgo: 'sso',
              department,
              role: authRole,
              provider: 'azure-ad',
              lastLoginAt: new Date(),
            },
          }).catch((err: any) => {
            console.error('Failed to create SSO user in SQL Server:', err);
            return null;
          });
        }

        // Log successful login audit
        await prisma.userLoginEvent.create({
          data: {
            userId: userRecord?.id || null,
            emailAttempted: normalizedEmail,
            outcome: 'success',
            userAgent: req.headers['user-agent']?.slice(0, 500) || 'Azure AD SSO',
          },
        }).catch(() => {});
      } catch (dbErr: any) {
        console.warn('⚠️ [SSO] SQL Server is unreachable (VPN may be off). Proceeding with SSO session:', dbErr.message);
      }
    }

    const compactOwnedAccounts = ownerInfo?.ownedAccounts
      ?.slice(0, 20)
      .map((a) => ({
        cloudProvider: a.cloudProvider,
        accountId: a.accountId,
        accountName: a.accountName,
        parentAccountId: a.parentAccountId || null,
      }));

    const authPayload = {
      id: userRecord?.id || `sso-${Date.now()}`,
      name: userRecord?.name || displayName,
      email: normalizedEmail,
      role: authRole,
      department: userRecord?.department || department,
      provider: 'azure-ad',
      loginTime: new Date().toISOString(),
      redirectUrl,
      ownedAccounts: compactOwnedAccounts,
    };

    const sessionToken = signToken({
      sub: String(authPayload.id),
      email: authPayload.email,
      name: authPayload.name,
      role: authPayload.role,
      department: authPayload.department,
      redirectUrl: authPayload.redirectUrl,
      ownedAccounts: authPayload.ownedAccounts,
    });

    setSessionCookie(res, sessionToken, req);

    const ssoCode = issueSsoExchangeCode(sessionToken);
    const targetUrl = new URL(returnUrl, baseUrl);
    targetUrl.searchParams.set('sso_user', JSON.stringify(authPayload));
    targetUrl.searchParams.set('sso_code', ssoCode);
    return res.redirect(targetUrl.toString());
  } catch (err: any) {
    console.error('Azure SSO callback exception:', err);
    const targetUrl = new URL(returnUrl, 'http://localhost');
    targetUrl.searchParams.set('sso_error', err.message || 'SSO authentication error');
    return res.redirect(targetUrl.toString());
  }
});

// First-party exchange of the one-time SSO code for the httpOnly cd_session cookie
router.post('/sso-exchange', (req: Request, res: Response) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!code) {
    return res.status(400).json({ error: 'MISSING_CODE', message: 'SSO exchange code is required.' });
  }
  const entry = ssoExchangeCodes.get(code);
  ssoExchangeCodes.delete(code);
  if (!entry || entry.expiresAt <= Date.now()) {
    return res.status(401).json({ error: 'INVALID_OR_EXPIRED_CODE', message: 'SSO exchange code is invalid or expired.' });
  }
  setSessionCookie(res, entry.token, req);
  return res.json({ ok: true, token: entry.token });
});

router.post('/logout', (req: Request, res: Response) => {
  clearSessionCookie(res, req);
  return res.json({ success: true });
});

router.get('/me', requireAuth, (req: Request, res: Response) => {
  return res.json({ user: req.user });
});

export default router;
