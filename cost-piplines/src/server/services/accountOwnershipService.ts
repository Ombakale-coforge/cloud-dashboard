import { ClientSecretCredential } from '@azure/identity';
import { ResourceGraphClient } from '@azure/arm-resourcegraph';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOrgAccountsMetadata } from '../routes/aws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OWNER_ROLE_DEF_GUID = '8e3af657-a8ff-443c-a75c-2fe8c4bcb635';
const OWNER_TAG_KEY_PATTERN =
  /(owner|created[\s_-]*by|creator|managed[\s_-]*by|contact|poc|spoc|manager|lead|team|maintainer|email|author|request(?:or|er))/i;
const EMAIL_EXTRACT_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CORPORATE_EQUIVALENT_DOMAINS = [
  'coforge.com',
  'encora.com',
  'coforgetech.com',
  'niit-tech.com',
  'cigniti.com',
];
const CORPORATE_DOMAIN_SET = new Set(CORPORATE_EQUIVALENT_DOMAINS);

export function expandCorporateEmailAliases(email: string, extraEmails?: string[]): Set<string> {
  const seeds = new Set<string>();
  for (const raw of [email, ...(extraEmails || [])]) {
    for (const em of extractEmails(raw)) {
      seeds.add(em);
    }
  }
  const expanded = new Set<string>(seeds);
  for (const em of seeds) {
    const atIdx = em.indexOf('@');
    if (atIdx <= 0) continue;
    const localPart = em.slice(0, atIdx);
    const domain = em.slice(atIdx + 1);
    if (CORPORATE_DOMAIN_SET.has(domain)) {
      for (const sisterDomain of CORPORATE_EQUIVALENT_DOMAINS) {
        expanded.add(`${localPart}@${sisterDomain}`);
      }
    }
  }
  return expanded;
}

export interface OwnedCloudAccount {
  cloudProvider: 'azure' | 'aws';
  accountId: string;
  accountName: string;
  parentAccountId?: string | null;
  state?: string | null;
  ownershipSources: string[];
  projectCode?: string | null;
  costCode?: string | null;
}

export interface RawSubRow {
  subscriptionId: string;
  name: string;
  state?: string;
  tags?: Record<string, unknown> | null;
}

export interface RawRgRow {
  name: string;
  subscriptionId: string;
  location?: string;
  tags?: Record<string, unknown> | null;
}

export interface RawRbacRow {
  subscriptionId: string;
  scope: string;
  principalId: string;
  principalType?: string;
}

export interface ResolvedPrincipal {
  displayName: string | null;
  emailOrUpn: string | null;
}

function clean(val: unknown): string {
  return typeof val === 'string' ? val.trim() : val == null ? '' : String(val).trim();
}

export function extractEmails(raw: unknown): string[] {
  const text = clean(raw);
  if (!text) return [];
  const matches = text.match(EMAIL_EXTRACT_RE) || [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

export function normalizeSubscriptionId(raw: string): string {
  return clean(raw).replace(/^\/subscriptions\//i, '').replace(/\/+$/, '').toLowerCase();
}

function pickTagValue(tags: Record<string, unknown> | null | undefined, keys: RegExp): string | null {
  if (!tags || typeof tags !== 'object') return null;
  for (const [rawK, rawV] of Object.entries(tags)) {
    const k = clean(rawK);
    const v = clean(rawV);
    if (k && v && keys.test(k)) return v;
  }
  return null;
}

function classifyRbacScope(scope: string): {
  kind: 'subscription' | 'resourceGroup' | 'other';
  resourceGroup?: string;
} {
  const normalized = clean(scope).replace(/\/+$/, '');
  if (/^\/subscriptions\/[^/]+$/i.test(normalized)) {
    return { kind: 'subscription' };
  }
  const rgExact = normalized.match(/^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)$/i);
  if (rgExact) {
    return { kind: 'resourceGroup', resourceGroup: rgExact[1] };
  }
  return { kind: 'other' };
}

export function buildAzureOwnershipIndex(
  subs: RawSubRow[],
  rgs: RawRgRow[],
  rbacRows: RawRbacRow[],
  resolvedPrincipals: Map<string, ResolvedPrincipal>
): Map<string, OwnedCloudAccount[]> {
  const subMeta = new Map<
    string,
    {
      subscriptionId: string;
      subscriptionName: string;
      state: string | null;
      projectCode: string | null;
      costCode: string | null;
    }
  >();

  // Map<email, Map<subscriptionId, { meta, sources: Set<string> }>>
  const emailMap = new Map<
    string,
    Map<
      string,
      {
        accountId: string;
        accountName: string;
        state: string | null;
        projectCode: string | null;
        costCode: string | null;
        sources: Set<string>;
      }
    >
  >();

  const addOwnership = (email: string, subId: string, sourceLabel: string) => {
    const normEmail = email.trim().toLowerCase();
    const meta = subMeta.get(subId);
    if (!normEmail || !meta) return;

    let bySub = emailMap.get(normEmail);
    if (!bySub) {
      bySub = new Map();
      emailMap.set(normEmail, bySub);
    }
    let entry = bySub.get(subId);
    if (!entry) {
      entry = {
        accountId: meta.subscriptionId,
        accountName: meta.subscriptionName,
        state: meta.state,
        projectCode: meta.projectCode,
        costCode: meta.costCode,
        sources: new Set(),
      };
      bySub.set(subId, entry);
    }
    entry.sources.add(sourceLabel);
  };

  for (const s of subs) {
    const subId = normalizeSubscriptionId(s.subscriptionId);
    if (!subId) continue;
    const projectCode = pickTagValue(s.tags, /^(project[\s_]*code|wbs([\s_]*code)?)$/i);
    const costCode = pickTagValue(s.tags, /^(cost[\s_]*(center|centre|code)([\s_]*code)?|cc([\s_]*code)?)$/i);

    subMeta.set(subId, {
      subscriptionId: subId,
      subscriptionName: clean(s.name) || subId,
      state: clean(s.state) || null,
      projectCode,
      costCode,
    });

    if (s.tags && typeof s.tags === 'object') {
      for (const [rawK, rawV] of Object.entries(s.tags)) {
        const k = clean(rawK);
        if (!k || !OWNER_TAG_KEY_PATTERN.test(k)) continue;
        for (const em of extractEmails(rawV)) {
          addOwnership(em, subId, `Subscription Tag: ${k}`);
        }
      }
    }
  }

  for (const rg of rgs) {
    const subId = normalizeSubscriptionId(rg.subscriptionId);
    const rgName = clean(rg.name);
    if (!subId || !rgName || !rg.tags || typeof rg.tags !== 'object') continue;
    for (const [rawK, rawV] of Object.entries(rg.tags)) {
      const k = clean(rawK);
      if (!k || !OWNER_TAG_KEY_PATTERN.test(k)) continue;
      for (const em of extractEmails(rawV)) {
        addOwnership(em, subId, `RG Tag: ${k} (${rgName})`);
      }
    }
  }

  for (const r of rbacRows) {
    const subId = normalizeSubscriptionId(r.subscriptionId);
    if (!subId) continue;
    const scopeInfo = classifyRbacScope(r.scope);
    if (scopeInfo.kind === 'other') continue;

    const pid = clean(r.principalId).toLowerCase();
    const principal = resolvedPrincipals.get(pid);
    if (!principal?.emailOrUpn) continue;

    const sourceLabel =
      scopeInfo.kind === 'subscription'
        ? 'RBAC Owner (Subscription)'
        : `RBAC Owner (RG: ${scopeInfo.resourceGroup})`;

    for (const em of extractEmails(principal.emailOrUpn)) {
      addOwnership(em, subId, sourceLabel);
    }
  }

  const out = new Map<string, OwnedCloudAccount[]>();
  for (const [email, subEntries] of emailMap.entries()) {
    const list: OwnedCloudAccount[] = Array.from(subEntries.values())
      .map((item) => ({
        cloudProvider: 'azure' as const,
        accountId: item.accountId,
        accountName: item.accountName,
        parentAccountId: 'azure-root',
        state: item.state,
        ownershipSources: Array.from(item.sources).sort(),
        projectCode: item.projectCode,
        costCode: item.costCode,
      }))
      .sort((a, b) => a.accountName.localeCompare(b.accountName, undefined, { sensitivity: 'base' }));
    out.set(email, list);
  }
  return out;
}

async function queryAllPages<T>(client: ResourceGraphClient, query: string): Promise<T[]> {
  const rows: T[] = [];
  let skipToken: string | undefined;

  do {
    const res = await client.resources({
      query,
      options: {
        resultFormat: 'objectArray',
        top: 1000,
        ...(skipToken ? { skipToken } : {}),
      },
    });
    if (Array.isArray(res.data)) {
      rows.push(...(res.data as T[]));
    }
    skipToken = res.skipToken || undefined;
  } while (skipToken);

  return rows;
}

async function resolvePrincipalsViaGraph(
  credential: ClientSecretCredential,
  principalIds: string[]
): Promise<Map<string, ResolvedPrincipal>> {
  const resolved = new Map<string, ResolvedPrincipal>();
  if (principalIds.length === 0) return resolved;

  try {
    const token = await credential.getToken('https://graph.microsoft.com/.default');
    if (!token?.token) return resolved;

    for (let i = 0; i < principalIds.length; i += 1000) {
      const batch = principalIds.slice(i, i + 1000);
      const resp = await fetch('https://graph.microsoft.com/v1.0/directoryObjects/getByIds', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ids: batch,
          types: ['user', 'group', 'servicePrincipal'],
        }),
      });
      if (!resp.ok) {
        console.warn(`[AzureOwnership] MS Graph getByIds HTTP ${resp.status}`);
        break;
      }
      const data = (await resp.json()) as { value?: Array<Record<string, unknown>> };
      for (const obj of data.value || []) {
        const id = clean(obj.id).toLowerCase();
        if (!id) continue;
        const principalEmails = [clean(obj.mail), clean(obj.userPrincipalName), clean(obj.appId)]
          .filter(Boolean)
          .join(' ');
        resolved.set(id, {
          displayName: clean(obj.displayName) || null,
          emailOrUpn: principalEmails || null,
        });
      }
    }
  } catch (err: any) {
    console.warn('[AzureOwnership] Graph principal resolution skipped:', err?.message || err);
  }

  return resolved;
}

async function fetchAzureOwnershipIndex(): Promise<Map<string, OwnedCloudAccount[]>> {
  const tenantId = clean(process.env.AZURE_TENANT_ID);
  const clientId = clean(process.env.AZURE_CLIENT_ID);
  const clientSecret = clean(process.env.AZURE_CLIENT_SECRET);
  if (!tenantId || !clientId || !clientSecret) {
    return new Map();
  }

  const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
  const rgClient = new ResourceGraphClient(credential);

  const [subs, rgs] = await Promise.all([
    queryAllPages<RawSubRow>(
      rgClient,
      `ResourceContainers
       | where type =~ 'microsoft.resources/subscriptions'
       | project subscriptionId, name, state = tostring(properties.state), tags`
    ),
    queryAllPages<RawRgRow>(
      rgClient,
      `ResourceContainers
       | where type =~ 'microsoft.resources/subscriptions/resourcegroups'
       | project name, subscriptionId, location, tags`
    ),
  ]);

  let rbacRows: RawRbacRow[] = [];
  try {
    rbacRows = await queryAllPages<RawRbacRow>(
      rgClient,
      `AuthorizationResources
       | where type =~ 'microsoft.authorization/roleassignments'
       | extend roleDefId = tolower(tostring(properties.roleDefinitionId))
       | where roleDefId endswith '/${OWNER_ROLE_DEF_GUID}'
       | extend scope = tostring(properties.scope)
       | extend principalId = tostring(properties.principalId)
       | extend principalType = tostring(properties.principalType)
       | project subscriptionId, scope, principalId, principalType`
    );
  } catch (err: any) {
    console.warn('[AzureOwnership] RBAC Owner query skipped:', err?.message || err);
  }

  const uniquePrincipalIds = Array.from(new Set(rbacRows.map((r) => clean(r.principalId)).filter(Boolean)));
  const resolvedPrincipals = await resolvePrincipalsViaGraph(credential, uniquePrincipalIds);

  return buildAzureOwnershipIndex(subs, rgs, rbacRows, resolvedPrincipals);
}

// ponytail: single-process in-memory 30m cache; if scaled across multiple server instances,
// persist the resolved snapshot into a SQL Server table instead of process memory.
let azureCache: {
  expiresAt: number;
  index?: Map<string, OwnedCloudAccount[]>;
  inflight?: Promise<Map<string, OwnedCloudAccount[]>>;
} = { expiresAt: 0 };

export function clearAzureOwnershipCache(): void {
  azureCache = { expiresAt: 0 };
}

export function warmAzureOwnershipCache(): void {
  getAzureOwnershipIndex(false).catch(() => {});
}

async function getAzureOwnershipIndex(forceRefresh = false): Promise<Map<string, OwnedCloudAccount[]>> {
  const now = Date.now();
  if (!forceRefresh && azureCache.index && azureCache.expiresAt > now) {
    return azureCache.index;
  }

  const startRefresh = (): Promise<Map<string, OwnedCloudAccount[]>> => {
    if (azureCache.inflight) return azureCache.inflight;
    const inflight = fetchAzureOwnershipIndex()
      .then((index) => {
        azureCache = { expiresAt: Date.now() + CACHE_TTL_MS, index };
        return index;
      })
      .catch((err) => {
        console.warn('[AzureOwnership] Resource Graph refresh failed:', err?.message || err);
        azureCache = azureCache.index ? { expiresAt: Date.now() + 60_000, index: azureCache.index } : { expiresAt: 0 };
        return azureCache.index || new Map<string, OwnedCloudAccount[]>();
      });
    azureCache = { expiresAt: azureCache.expiresAt, index: azureCache.index, inflight };
    return inflight;
  };

  // Stale-while-revalidate: serve cached Azure index immediately and refresh in background
  if (!forceRefresh && azureCache.index && azureCache.index.size > 0) {
    startRefresh().catch(() => {});
    return azureCache.index;
  }

  return startRefresh();
}

function getLocalFallbackAzureAccounts(aliasSet: Set<string>): OwnedCloudAccount[] {
  const seen = new Map<string, OwnedCloudAccount>();
  if (aliasSet.size === 0) return [];
  try {
    const azurePath = path.resolve(__dirname, '../../../data/unbudgeted_azure_accounts.json');
    if (!fs.existsSync(azurePath)) return [];
    const list = JSON.parse(fs.readFileSync(azurePath, 'utf8'));
    if (!Array.isArray(list)) return [];
    for (const item of list) {
      const rawEmails = `${item.contactEmail || ''} ${item.ownerEmail || ''} ${item.email || ''}`;
      const emails = extractEmails(rawEmails);
      if (!emails.some((em) => aliasSet.has(em))) continue;
      const subId = normalizeSubscriptionId(item.accountId || item.subscriptionId || '');
      if (!subId || seen.has(subId)) continue;
      seen.set(subId, {
        cloudProvider: 'azure',
        accountId: subId,
        accountName: clean(item.accountName || item.subscriptionName) || subId,
        parentAccountId: 'azure-root',
        state: clean(item.status) || 'Enabled',
        ownershipSources: ['Azure Point of Contact'],
        projectCode: null,
        costCode: null,
      });
    }
  } catch (err: any) {
    console.warn('[Azure Ownership] Could not read unbudgeted_azure_accounts.json:', err.message);
  }
  return Array.from(seen.values()).sort((a, b) =>
    a.accountName.localeCompare(b.accountName, undefined, { sensitivity: 'base' })
  );
}

async function getOwnedAwsAccounts(
  normalizedEmail: string,
  extraEmails?: string[]
): Promise<OwnedCloudAccount[]> {
  const aliasSet = expandCorporateEmailAliases(normalizedEmail, extraEmails);
  if (aliasSet.size === 0) return [];

  const matchesAlias = (emails: string[]) => emails.some((em) => aliasSet.has(em));
  const seen = new Map<string, { account: OwnedCloudAccount; sources: Set<string> }>();

  const recordMatch = (
    accountId: string,
    accountName: string,
    parentAccountId: string,
    state: string,
    source: string,
    projectCode?: string | null
  ) => {
    let existing = seen.get(accountId);
    if (!existing) {
      existing = {
        account: {
          cloudProvider: 'aws',
          accountId,
          accountName: accountName || accountId,
          parentAccountId,
          state: state || 'ACTIVE',
          ownershipSources: [],
          projectCode: projectCode || null,
          costCode: null,
        },
        sources: new Set(),
      };
      seen.set(accountId, existing);
    } else if (projectCode && !existing.account.projectCode) {
      existing.account.projectCode = projectCode;
    }
    existing.sources.add(source);
  };

  // 1. Query live/cached AWS Organizations metadata (30m cache + stale-while-revalidate; 15s cold timeout)
  try {
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('AWS Org metadata lookup timed out')), 15000)
    );
    const results = await Promise.race([
      Promise.allSettled([
        getOrgAccountsMetadata('account-1'),
        getOrgAccountsMetadata('account-2'),
      ]),
      timeoutPromise,
    ]);

    const configIds = ['account-1', 'account-2'];
    results.forEach((res, idx) => {
      if (res.status !== 'fulfilled') return;
      const configId = configIds[idx];
      for (const acc of res.value.values()) {
        const accountEmailMatched = acc.email ? matchesAlias(extractEmails(acc.email)) : false;
        const tagEmailMatched = Array.isArray(acc.ownerEmails) && matchesAlias(acc.ownerEmails);
        if (!accountEmailMatched && !tagEmailMatched) continue;

        if (accountEmailMatched) {
          recordMatch(acc.id, acc.name || acc.id, configId, acc.status || 'ACTIVE', 'AWS Account Email', acc.wbsCode);
        }
        if (tagEmailMatched) {
          recordMatch(acc.id, acc.name || acc.id, configId, acc.status || 'ACTIVE', 'AWS Org Tag', acc.wbsCode);
        }
      }
    });
  } catch (err: any) {
    console.warn('[AWS Ownership] Live AWS Org lookup skipped:', err?.message || err);
  }

  // 2. Supplement/fallback from local snapshots (data/aws_live_tags.json & data/unbudgeted_aws_accounts.json)
  try {
    const liveTagsPath = path.resolve(__dirname, '../../../data/aws_live_tags.json');
    if (fs.existsSync(liveTagsPath)) {
      const liveList = JSON.parse(fs.readFileSync(liveTagsPath, 'utf8'));
      if (Array.isArray(liveList)) {
        for (const item of liveList) {
          const tagTexts = Object.entries(item.tags || {})
            .filter(([k]) => OWNER_TAG_KEY_PATTERN.test(k))
            .map(([, v]) => clean(v))
            .join(' ');
          const allEmails = extractEmails(`${item.email || ''} ${tagTexts}`);
          if (!matchesAlias(allEmails)) continue;
          const configId = /coforge|5131/i.test(String(item.organization || '')) ? 'account-2' : 'account-1';
          recordMatch(item.accountId, item.accountName || item.accountId, configId, item.status || 'ACTIVE', 'AWS Org Tag');
        }
      }
    }
  } catch (err: any) {
    console.warn('[AWS Ownership] Could not read aws_live_tags.json:', err.message);
  }

  try {
    const unbudgetedPath = path.resolve(__dirname, '../../../data/unbudgeted_aws_accounts.json');
    if (fs.existsSync(unbudgetedPath)) {
      const unbudgetedList = JSON.parse(fs.readFileSync(unbudgetedPath, 'utf8'));
      if (Array.isArray(unbudgetedList)) {
        for (const item of unbudgetedList) {
          const rawEmails = `${item.contactEmail || ''} ${item.ownerEmail || ''} ${item.email || ''}`;
          const contactEmails = extractEmails(rawEmails);
          if (!matchesAlias(contactEmails)) continue;

          let configId = 'account-1';
          if (item.parentAccount && (/account-2/i.test(item.parentAccount) || /5131/i.test(item.parentAccount))) {
            configId = 'account-2';
          }
          recordMatch(item.accountId, item.accountName || item.accountId, configId, item.status || 'ACTIVE', 'AWS Point of Contact');
        }
      }
    }
  } catch (err: any) {
    console.warn('[AWS Point of Contact] Could not read unbudgeted_aws_accounts.json:', err.message);
  }

  return Array.from(seen.values())
    .map(({ account, sources }) => ({
      ...account,
      ownershipSources: Array.from(sources).sort(),
    }))
    .sort((a, b) => a.accountName.localeCompare(b.accountName, undefined, { sensitivity: 'base' }));
}

export async function getOwnedCloudAccounts(
  email: string,
  options?: { forceRefresh?: boolean; extraEmails?: string[] }
): Promise<OwnedCloudAccount[]> {
  const normalizedEmail = clean(email).toLowerCase();
  const aliasSet = expandCorporateEmailAliases(normalizedEmail, options?.extraEmails);
  if (aliasSet.size === 0) return [];

  const azureTimeout = new Promise<Map<string, OwnedCloudAccount[]>>((resolve) =>
    setTimeout(() => resolve(new Map()), 15000)
  );

  const [azureIndex, awsOwned] = await Promise.all([
    Promise.race([getAzureOwnershipIndex(Boolean(options?.forceRefresh)), azureTimeout]),
    getOwnedAwsAccounts(normalizedEmail, options?.extraEmails),
  ]);

  const azureSeen = new Map<string, OwnedCloudAccount>();
  for (const alias of aliasSet) {
    for (const acc of azureIndex.get(alias) || []) {
      if (!azureSeen.has(acc.accountId)) {
        azureSeen.set(acc.accountId, acc);
      }
    }
  }
  // Supplement/fallback with local Azure owner contacts if Resource Graph was cold or missed a subscription
  for (const acc of getLocalFallbackAzureAccounts(aliasSet)) {
    if (!azureSeen.has(acc.accountId)) {
      azureSeen.set(acc.accountId, acc);
    }
  }
  const azureOwned = Array.from(azureSeen.values()).sort((a, b) =>
    a.accountName.localeCompare(b.accountName, undefined, { sensitivity: 'base' })
  );
  return [...awsOwned, ...azureOwned];
}

export async function findOwnedAccount(
  email: string,
  provider: 'azure' | 'aws' | 'gcp',
  accountId: string,
  accountName?: string
): Promise<OwnedCloudAccount | null> {
  if (provider === 'gcp') return null;
  const owned = await getOwnedCloudAccounts(email);
  const normId = provider === 'azure' ? normalizeSubscriptionId(accountId) : clean(accountId).toLowerCase();
  const normName = clean(accountName).toLowerCase();

  return (
    owned.find((a) => {
      if (a.cloudProvider !== provider) return false;
      const candidateId = provider === 'azure' ? normalizeSubscriptionId(a.accountId) : clean(a.accountId).toLowerCase();
      if (normId && candidateId === normId) return true;
      if (normName && a.accountName.toLowerCase() === normName) return true;
      return false;
    }) || null
  );
}

export interface AccountRedirectInfo {
  isOwner: boolean;
  redirectUrl: string;
  primaryAccount: OwnedCloudAccount;
  ownedAccounts: OwnedCloudAccount[];
}

export async function getUserAccountRedirect(
  email: string,
  extraEmails?: string[]
): Promise<AccountRedirectInfo | null> {
  const normalizedEmail = clean(email).toLowerCase();
  if (!normalizedEmail && (!extraEmails || extraEmails.length === 0)) return null;

  const accounts = await getOwnedCloudAccounts(normalizedEmail, { extraEmails });
  if (!accounts || accounts.length === 0) return null;

  // Prefer Practice-AI-PROD if present, then an ACTIVE AWS account, then any ACTIVE account, else first
  const primaryAccount =
    accounts.find((a) => /Practice-AI-PROD/i.test(a.accountName)) ||
    accounts.find((a) => a.cloudProvider === 'aws' && (a.state || '').toUpperCase() === 'ACTIVE') ||
    accounts.find((a) => ['ACTIVE', 'ENABLED'].includes((a.state || '').toUpperCase())) ||
    accounts[0];

  let redirectUrl = '/newrequest';
  if (primaryAccount.cloudProvider === 'aws') {
    redirectUrl = `/linked-accounts/${encodeURIComponent(primaryAccount.accountId)}?account=${encodeURIComponent(primaryAccount.parentAccountId || 'account-1')}`;
  } else if (primaryAccount.cloudProvider === 'azure') {
    const cleanSubId = (primaryAccount.accountId || '').replace(/^\/?subscriptions\//i, '').trim();
    const nameQuery = primaryAccount.accountName
      ? `?name=${encodeURIComponent(primaryAccount.accountName)}`
      : '';
    redirectUrl = `/azure/subscriptions/${encodeURIComponent(cleanSubId)}${nameQuery}`;
  }

  return {
    isOwner: true,
    redirectUrl,
    primaryAccount,
    ownedAccounts: accounts,
  };
}
