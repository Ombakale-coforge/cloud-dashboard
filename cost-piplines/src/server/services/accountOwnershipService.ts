import { ClientSecretCredential } from '@azure/identity';
import { ResourceGraphClient } from '@azure/arm-resourcegraph';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOrgAccountsMetadata } from '../routes/aws.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OWNER_ROLE_DEF_GUID = '8e3af657-a8ff-443c-a75c-2fe8c4bcb635';
export const SHARED_ADMIN_SUB_THRESHOLD = 15;
export const OWNER_TAG_KEY_PATTERN =
  /(owner|created[\s_-]*by|creator|managed[\s_-]*by|contact|poc|spoc|manager|lead|team|maintainer|email|author|request(?:or|er))/i;
const OWNER_NAME_TAG_KEY_PATTERN =
  /^((account|project|sub(?:scription)?|app(?:lication)?|business|technical|resource)[\s_-]*)?(owner|contact|poc|spoc|manager|lead|created[\s_-]*by|request(?:or|er))([\s_-]*name)?$/i;
const PLACEHOLDER_OWNER_RE =
  /^(unknown|unassigned|none|n\/a|na|nil|null|tbd|pending|-+|_+)$/i;
const GENERIC_ALERT_LOCAL_RE =
  /(email[-_.]?alerts?|cost[-_.]?alerts?|budget[-_.]?alerts?|finops[-_.]?alerts?|cloud\.support|no[-_.]?reply|noreply|donotreply)/i;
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
  odataType?: string | null;
}

export interface AzureSubscriptionOwnerEntry {
  subscriptionId: string;
  subscriptionName: string;
  subTagEmails: string[];
  rgTagEmailsByRg: Map<string, string[]>;
  rbacSubOwnerEmails: string[];
  rbacRgOwnerEmailsByRg: Map<string, string[]>;
  wbsCode?: string | null;
  subOwnerTagName?: string | null;
  rgOwnerTagNameByRg?: Map<string, string>;
  displayNameByEmail?: Map<string, string>;
  subCountByEmail?: Map<string, number>;
}

export interface AzureManualBudgetContactRow {
  accountId: string;
  accountName?: string | null;
  alertEmail?: string | null;
  alertEmails?: string[] | null;
  contactName?: string | null;
  isActive?: boolean;
}

export interface AzureBudgetContactRow {
  subscriptionId: string;
  subscriptionName?: string | null;
  resourceGroup?: string | null;
  scopeType?: string | null;
  contactEmails?: string | string[] | null;
  status?: string | null;
  amount?: unknown;
  endDate?: Date | string | null;
}

export type AzureRecipientPrimarySource =
  | 'curated'
  | 'rbac_rg_owner'
  | 'rbac_sub_owner'
  | 'fallback'
  | 'none';

export interface AzureAlertRecipientResolution {
  recipients: string[];
  contactName: string | null;
  source: AzureRecipientPrimarySource;
  sourcesUsed: string[];
  usedFallback: boolean;
}

export const AZURE_FALLBACK_ROUTING_BANNER_HTML = `<div style="margin:0 0 16px;padding:10px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;font-size:12px;color:#92400e;">
  <strong>Fallback Routing:</strong> No owner email could be found for this Azure subscription (checked manual budgets, Azure ARM budget contacts, owner tags, and RBAC Owners &mdash; subscription may belong to another Entra tenant). Add an owner in FinOps Budgets to route future alerts directly.
</div>`;

export const AZURE_FALLBACK_ROUTING_BANNER_TEXT =
  'Fallback Routing: No owner email could be found for this Azure subscription (checked manual budgets, Azure ARM budget contacts, owner tags, and RBAC Owners - subscription may belong to another Entra tenant). Add an owner in FinOps Budgets to route future alerts directly.';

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

function normalizeDisplayName(raw: unknown): string {
  return clean(raw).replace(/[\u2010-\u2015]/g, '-').toLowerCase();
}

export function isHumanOrGroupPrincipal(
  principalType?: string | null,
  odataType?: string | null
): boolean {
  if (clean(principalType).toLowerCase() === 'serviceprincipal') return false;
  if (clean(odataType).toLowerCase().includes('serviceprincipal')) return false;
  return true;
}

export function parseEmailSources(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.flatMap((item) => extractEmails(item))));
  }
  const text = clean(raw);
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.flatMap((item) => extractEmails(item))));
      }
    } catch {
      // fall through to extractEmails
    }
  }
  return extractEmails(text);
}

export function resolveGlobalAlertCcEmails(overrideCc?: string | string[] | null): string[] {
  return parseEmailSources(
    overrideCc ??
      (process.env.ALERT_CC_EMAIL ||
        process.env.AZURE_BURST_CC_EMAIL ||
        process.env.BURST_ALERT_CC_EMAIL ||
        '')
  );
}

export function resolveAzureFallbackEmails(overrideFallback?: string | string[] | null): string[] {
  return parseEmailSources(
    overrideFallback ??
      (process.env.ALERT_FALLBACK_EMAIL ||
        process.env.AZURE_BURST_FALLBACK_EMAIL ||
        process.env.BURST_ALERT_FALLBACK_EMAIL ||
        process.env.ALERT_EMAIL_TO ||
        '')
  );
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

export function buildAzureSubscriptionOwnerDirectory(
  subs: RawSubRow[],
  rgs: RawRgRow[],
  rbacRows: RawRbacRow[],
  resolvedPrincipals: Map<string, ResolvedPrincipal>
): Map<string, AzureSubscriptionOwnerEntry> {
  const buckets = new Map<
    string,
    {
      subscriptionId: string;
      subscriptionName: string;
      subTagEmails: Set<string>;
      rgTagEmailsByRg: Map<string, Set<string>>;
      rbacSubOwnerEmails: Set<string>;
      rbacRgOwnerEmailsByRg: Map<string, Set<string>>;
      wbsCode: string | null;
      subOwnerTagName: string | null;
      rgOwnerTagNameByRg: Map<string, string>;
    }
  >();

  const getOrCreate = (rawSubId: string, subName?: string) => {
    const subId = normalizeSubscriptionId(rawSubId);
    if (!subId) return null;
    let entry = buckets.get(subId);
    if (!entry) {
      entry = {
        subscriptionId: subId,
        subscriptionName: clean(subName) || subId,
        subTagEmails: new Set(),
        rgTagEmailsByRg: new Map(),
        rbacSubOwnerEmails: new Set(),
        rbacRgOwnerEmailsByRg: new Map(),
        wbsCode: null,
        subOwnerTagName: null,
        rgOwnerTagNameByRg: new Map(),
      };
      buckets.set(subId, entry);
    } else if (entry.subscriptionName === entry.subscriptionId && clean(subName)) {
      entry.subscriptionName = clean(subName);
    }
    return entry;
  };

  const addToMapSet = (map: Map<string, Set<string>>, key: string, emails: string[]) => {
    if (!key || emails.length === 0) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    emails.forEach((em) => set!.add(em));
  };

  const extractPlainOwnerTagName = (
    tags: Record<string, unknown> | null | undefined
  ): string | null => {
    if (!tags || typeof tags !== 'object') return null;
    for (const [rawK, rawV] of Object.entries(tags)) {
      const k = clean(rawK);
      const v = clean(rawV);
      if (!k || !v || !OWNER_NAME_TAG_KEY_PATTERN.test(k)) continue;
      if (v.includes('@') || PLACEHOLDER_OWNER_RE.test(v)) continue;
      return v;
    }
    return null;
  };

  for (const s of subs) {
    const entry = getOrCreate(s.subscriptionId, s.name);
    if (!entry) continue;
    if (!entry.wbsCode) {
      entry.wbsCode =
        pickTagValue(s.tags, /^(project[\s_]*code|wbs([\s_]*code)?)$/i) ||
        pickTagValue(s.tags, /^(cost[\s_]*(center|centre|code)([\s_]*code)?|cc([\s_]*code)?)$/i);
    }
    if (!entry.subOwnerTagName) {
      entry.subOwnerTagName = extractPlainOwnerTagName(s.tags);
    }
    if (!s.tags || typeof s.tags !== 'object') continue;
    for (const [rawK, rawV] of Object.entries(s.tags)) {
      const k = clean(rawK);
      if (!k || !OWNER_TAG_KEY_PATTERN.test(k)) continue;
      for (const em of extractEmails(rawV)) {
        entry.subTagEmails.add(em);
      }
    }
  }

  for (const rg of rgs) {
    const entry = getOrCreate(rg.subscriptionId);
    const rgKey = clean(rg.name).toLowerCase();
    if (!entry || !rgKey || !rg.tags || typeof rg.tags !== 'object') continue;
    if (!entry.rgOwnerTagNameByRg.has(rgKey)) {
      const plainName = extractPlainOwnerTagName(rg.tags);
      if (plainName) entry.rgOwnerTagNameByRg.set(rgKey, plainName);
    }
    for (const [rawK, rawV] of Object.entries(rg.tags)) {
      const k = clean(rawK);
      if (!k || !OWNER_TAG_KEY_PATTERN.test(k)) continue;
      addToMapSet(entry.rgTagEmailsByRg, rgKey, extractEmails(rawV));
    }
  }

  for (const r of rbacRows) {
    const entry = getOrCreate(r.subscriptionId);
    if (!entry) continue;
    const scopeInfo = classifyRbacScope(r.scope);
    if (scopeInfo.kind === 'other') continue;

    const pid = clean(r.principalId).toLowerCase();
    const principal = resolvedPrincipals.get(pid);
    if (!principal?.emailOrUpn) continue;
    if (!isHumanOrGroupPrincipal(r.principalType, principal.odataType)) continue;

    const emails = extractEmails(principal.emailOrUpn);
    if (scopeInfo.kind === 'subscription') {
      emails.forEach((em) => entry.rbacSubOwnerEmails.add(em));
    } else if (scopeInfo.resourceGroup) {
      addToMapSet(entry.rbacRgOwnerEmailsByRg, scopeInfo.resourceGroup.toLowerCase(), emails);
    }
  }

  const displayNameByEmail = new Map<string, string>();
  for (const p of resolvedPrincipals.values()) {
    if (!isHumanOrGroupPrincipal(undefined, p.odataType)) continue;
    const dName = clean(p.displayName);
    if (!dName || !p.emailOrUpn) continue;
    for (const em of extractEmails(p.emailOrUpn)) {
      if (!displayNameByEmail.has(em)) {
        displayNameByEmail.set(em, dName);
      }
    }
  }

  const subCountByEmail = new Map<string, number>();
  for (const b of buckets.values()) {
    const subEmails = new Set<string>();
    b.subTagEmails.forEach((em) => subEmails.add(em));
    b.rbacSubOwnerEmails.forEach((em) => subEmails.add(em));
    for (const set of b.rgTagEmailsByRg.values()) set.forEach((em) => subEmails.add(em));
    for (const set of b.rbacRgOwnerEmailsByRg.values()) set.forEach((em) => subEmails.add(em));
    for (const em of subEmails) {
      subCountByEmail.set(em, (subCountByEmail.get(em) || 0) + 1);
    }
  }

  const out = new Map<string, AzureSubscriptionOwnerEntry>();
  for (const [subId, b] of buckets.entries()) {
    const rgTagEmailsByRg = new Map<string, string[]>();
    for (const [rg, set] of b.rgTagEmailsByRg.entries()) {
      rgTagEmailsByRg.set(rg, Array.from(set));
    }
    const rbacRgOwnerEmailsByRg = new Map<string, string[]>();
    for (const [rg, set] of b.rbacRgOwnerEmailsByRg.entries()) {
      rbacRgOwnerEmailsByRg.set(rg, Array.from(set));
    }
    out.set(subId, {
      subscriptionId: b.subscriptionId,
      subscriptionName: b.subscriptionName,
      subTagEmails: Array.from(b.subTagEmails),
      rgTagEmailsByRg,
      rbacSubOwnerEmails: Array.from(b.rbacSubOwnerEmails),
      rbacRgOwnerEmailsByRg,
      wbsCode: b.wbsCode,
      subOwnerTagName: b.subOwnerTagName,
      rgOwnerTagNameByRg: b.rgOwnerTagNameByRg,
      displayNameByEmail,
      subCountByEmail,
    });
  }
  return out;
}

export function resolveAzureAlertRecipients(params: {
  subscriptionId: string;
  subscriptionName?: string | null;
  resourceGroup?: string | null;
  budgetContactEmails?: string | string[] | null;
  manualAzureBudgets?: AzureManualBudgetContactRow[];
  syncedAzureBudgets?: AzureBudgetContactRow[];
  ownerDirectory?: Map<string, AzureSubscriptionOwnerEntry>;
  fallbackEmails?: string | string[] | null;
  rbacExcludeEmails?: string | string[] | null;
}): AzureAlertRecipientResolution {
  const cleanSubId = normalizeSubscriptionId(params.subscriptionId);
  const normSubName = normalizeDisplayName(params.subscriptionName);
  const rgLower = clean(params.resourceGroup).toLowerCase();

  const curated = new Set<string>();
  const sourcesUsed: string[] = [];
  let contactName: string | null = null;

  const addUnique = (emails: string[], sourceTag: string) => {
    let added = false;
    for (const em of emails) {
      if (!curated.has(em)) {
        curated.add(em);
        added = true;
      }
    }
    if (added && !sourcesUsed.includes(sourceTag)) {
      sourcesUsed.push(sourceTag);
    }
  };

  // Tier 1: Manual budgets (cloud_account_budgets)
  const activeManual = (params.manualAzureBudgets || []).filter((b) => b.isActive !== false);
  const matchedManual = activeManual.filter((b) => {
    const bId = normalizeSubscriptionId(b.accountId);
    const bName = normalizeDisplayName(b.accountName);
    const bIdAsName = normalizeDisplayName(b.accountId);
    return (
      (cleanSubId && bId === cleanSubId) ||
      (normSubName && (bName === normSubName || bIdAsName === normSubName))
    );
  });
  for (const m of matchedManual) {
    if (!contactName && clean(m.contactName)) {
      contactName = clean(m.contactName);
    }
    const emails = parseEmailSources(m.alertEmails?.length ? m.alertEmails : m.alertEmail);
    addUnique(emails, 'manual_budget');
  }

  // Tier 2: Azure ARM budget contact_emails
  if (params.budgetContactEmails) {
    addUnique(parseEmailSources(params.budgetContactEmails), 'azure_budget_contact');
  }
  if (params.syncedAzureBudgets && params.syncedAzureBudgets.length > 0) {
    const now = new Date();
    const matchingSynced = params.syncedAzureBudgets.filter((b) => {
      if (b.status && b.status !== 'BUDGETED') return false;
      if (b.amount !== undefined && Number(b.amount || 0) <= 0) return false;
      if (b.endDate && new Date(b.endDate) < now) return false;
      const bSubId = normalizeSubscriptionId(b.subscriptionId);
      const bSubName = normalizeDisplayName(b.subscriptionName);
      const subMatches =
        (cleanSubId && bSubId === cleanSubId) || (normSubName && bSubName === normSubName);
      if (!subMatches) return false;
      if (rgLower) {
        return clean(b.resourceGroup).toLowerCase() === rgLower;
      }
      return true;
    });
    for (const s of matchingSynced) {
      addUnique(parseEmailSources(s.contactEmails), 'azure_budget_contact');
    }
  }

  // Tier 3: Azure Resource Graph Owner Tags (RG + Sub)
  let dirEntry = cleanSubId ? params.ownerDirectory?.get(cleanSubId) : undefined;
  if (!dirEntry && normSubName && params.ownerDirectory) {
    for (const candidate of params.ownerDirectory.values()) {
      if (normalizeDisplayName(candidate.subscriptionName) === normSubName) {
        dirEntry = candidate;
        break;
      }
    }
  }
  if (dirEntry) {
    if (rgLower) {
      addUnique(dirEntry.rgTagEmailsByRg.get(rgLower) || [], 'rg_owner_tag');
    }
    addUnique(dirEntry.subTagEmails, 'sub_owner_tag');
  }

  if (curated.size > 0) {
    return {
      recipients: Array.from(curated),
      contactName,
      source: 'curated',
      sourcesUsed,
      usedFallback: false,
    };
  }

  // Tier 4: Fallback to RBAC Owners (User/Group only)
  const excludeRaw =
    params.rbacExcludeEmails !== undefined
      ? params.rbacExcludeEmails
      : process.env.AZURE_RBAC_EXCLUDE_EMAILS || '';
  const excludeSet = new Set(parseEmailSources(excludeRaw));
  const filterRbac = (emails: string[]) => emails.filter((em) => !excludeSet.has(em));

  if (dirEntry) {
    if (rgLower) {
      const rgRbac = filterRbac(dirEntry.rbacRgOwnerEmailsByRg.get(rgLower) || []);
      if (rgRbac.length > 0) {
        return {
          recipients: rgRbac,
          contactName: null,
          source: 'rbac_rg_owner',
          sourcesUsed: ['rbac_rg_owner'],
          usedFallback: false,
        };
      }
    }
    const subRbac = filterRbac(dirEntry.rbacSubOwnerEmails);
    if (subRbac.length > 0) {
      return {
        recipients: subRbac,
        contactName: null,
        source: 'rbac_sub_owner',
        sourcesUsed: ['rbac_sub_owner'],
        usedFallback: false,
      };
    }
  }

  // Tier 5: Fallback / backup email
  const fallback = parseEmailSources(params.fallbackEmails);
  if (fallback.length > 0) {
    return {
      recipients: fallback,
      contactName: null,
      source: 'fallback',
      sourcesUsed: ['fallback'],
      usedFallback: true,
    };
  }

  return {
    recipients: [],
    contactName: null,
    source: 'none',
    sourcesUsed: [],
    usedFallback: true,
  };
}

export function isGenericAlertEmail(
  email: string,
  extraGenericEmails?: string[]
): boolean {
  const norm = clean(email).toLowerCase();
  if (!norm) return true;
  if (extraGenericEmails?.some((e) => clean(e).toLowerCase() === norm)) {
    return true;
  }
  const localPart = norm.split('@')[0] || '';
  return GENERIC_ALERT_LOCAL_RE.test(localPart);
}

export function formatOwnerNameFromEmail(email: string): string {
  const norm = clean(email).toLowerCase();
  const localPart = norm.split('@')[0] || '';
  if (!localPart) return '';
  const rawTokens = localPart.split(/[._-]+/).filter(Boolean);
  if (rawTokens.length === 0) return '';
  const nonDigitTokens = rawTokens.filter((t) => !/^\d+$/.test(t));
  const tokens = nonDigitTokens.length > 0 ? nonDigitTokens : rawTokens;
  return tokens
    .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
    .join(' ');
}

export interface AzureOwnerDisplay {
  ownerName: string | null;
  ownerEmail: string | null;
  wbsCode: string | null;
}

export function resolveAzureOwnerDisplay(params: {
  subscriptionId: string;
  subscriptionName?: string | null;
  resourceGroup?: string | null;
  budgetContactEmails?: string | string[] | null;
  manualAzureBudgets?: AzureManualBudgetContactRow[];
  syncedAzureBudgets?: AzureBudgetContactRow[];
  ownerDirectory?: Map<string, AzureSubscriptionOwnerEntry>;
  rbacExcludeEmails?: string | string[] | null;
  extraGenericEmails?: string[];
  sharedAdminThreshold?: number;
}): AzureOwnerDisplay {
  const cleanSubId = normalizeSubscriptionId(params.subscriptionId);
  const normSubName = normalizeDisplayName(params.subscriptionName);
  const rgLower = clean(params.resourceGroup).toLowerCase();
  const threshold = params.sharedAdminThreshold ?? SHARED_ADMIN_SUB_THRESHOLD;

  let dirEntry = cleanSubId ? params.ownerDirectory?.get(cleanSubId) : undefined;
  if (!dirEntry && normSubName && params.ownerDirectory) {
    for (const candidate of params.ownerDirectory.values()) {
      if (normalizeDisplayName(candidate.subscriptionName) === normSubName) {
        dirEntry = candidate;
        break;
      }
    }
  }
  const wbsCode = dirEntry?.wbsCode ?? null;

  const pickBestHumanEmail = (rawEmails: string[]): string | null => {
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawEmails) {
      const em = clean(raw).toLowerCase();
      if (!em || seen.has(em)) continue;
      seen.add(em);
      if (!isGenericAlertEmail(em, params.extraGenericEmails)) {
        candidates.push(em);
      }
    }
    if (candidates.length === 0) return null;
    const dedicated = candidates.find(
      (em) => (dirEntry?.subCountByEmail?.get(em) ?? 0) < threshold
    );
    return dedicated || candidates[0];
  };

  const resolveName = (email: string, preferredName?: string | null): string | null => {
    const pref = clean(preferredName);
    if (pref) return pref;
    const graphName = clean(dirEntry?.displayNameByEmail?.get(email));
    if (graphName) return graphName;
    const formatted = formatOwnerNameFromEmail(email);
    return formatted || null;
  };

  // Tier 1: Manual FinOps budgets (cloud_account_budgets)
  const activeManual = (params.manualAzureBudgets || []).filter((b) => b.isActive !== false);
  const matchedManual = activeManual.filter((b) => {
    const bId = normalizeSubscriptionId(b.accountId);
    const bName = normalizeDisplayName(b.accountName);
    const bIdAsName = normalizeDisplayName(b.accountId);
    return (
      (cleanSubId && bId === cleanSubId) ||
      (normSubName && (bName === normSubName || bIdAsName === normSubName))
    );
  });
  let manualContactName: string | null = null;
  const manualEmails: string[] = [];
  for (const m of matchedManual) {
    if (!manualContactName && clean(m.contactName)) {
      manualContactName = clean(m.contactName);
    }
    manualEmails.push(...parseEmailSources(m.alertEmails?.length ? m.alertEmails : m.alertEmail));
  }
  const manualEmail = pickBestHumanEmail(manualEmails);
  if (manualEmail || manualContactName) {
    return {
      ownerName: manualEmail ? resolveName(manualEmail, manualContactName) : manualContactName,
      ownerEmail: manualEmail,
      wbsCode,
    };
  }

  // Tier 2: Curated non-generic emails
  // (a) This budget's own contactEmails
  const ownBudgetEmail = pickBestHumanEmail(parseEmailSources(params.budgetContactEmails));
  if (ownBudgetEmail) {
    return { ownerName: resolveName(ownBudgetEmail), ownerEmail: ownBudgetEmail, wbsCode };
  }

  // (b) RG Owner tag (when RG-scoped) -> Subscription Owner tag
  if (dirEntry) {
    if (rgLower) {
      const rgTagEmail = pickBestHumanEmail(dirEntry.rgTagEmailsByRg.get(rgLower) || []);
      if (rgTagEmail) {
        return { ownerName: resolveName(rgTagEmail), ownerEmail: rgTagEmail, wbsCode };
      }
    }
    const subTagEmail = pickBestHumanEmail(dirEntry.subTagEmails);
    if (subTagEmail) {
      return { ownerName: resolveName(subTagEmail), ownerEmail: subTagEmail, wbsCode };
    }
  }

  // (c) Sibling active ARM budgets on the same subscription (scope-isolated)
  if (params.syncedAzureBudgets && params.syncedAzureBudgets.length > 0) {
    const now = new Date();
    const matchingSiblings = params.syncedAzureBudgets.filter((b) => {
      if (b.status && b.status !== 'BUDGETED') return false;
      if (b.amount !== undefined && Number(b.amount || 0) <= 0) return false;
      if (b.endDate && new Date(b.endDate) < now) return false;
      const bSubId = normalizeSubscriptionId(b.subscriptionId);
      const bSubName = normalizeDisplayName(b.subscriptionName);
      return (cleanSubId && bSubId === cleanSubId) || (normSubName && bSubName === normSubName);
    });

    if (rgLower) {
      const sameRgEmails = matchingSiblings
        .filter((b) => clean(b.resourceGroup).toLowerCase() === rgLower)
        .flatMap((b) => parseEmailSources(b.contactEmails));
      const sameRgEmail = pickBestHumanEmail(sameRgEmails);
      if (sameRgEmail) {
        return { ownerName: resolveName(sameRgEmail), ownerEmail: sameRgEmail, wbsCode };
      }
    }

    const subScopedEmails = matchingSiblings
      .filter((b) => b.scopeType !== 'RESOURCE_GROUP' && !clean(b.resourceGroup))
      .flatMap((b) => parseEmailSources(b.contactEmails));
    const siblingSubEmail = pickBestHumanEmail(subScopedEmails);
    if (siblingSubEmail) {
      return { ownerName: resolveName(siblingSubEmail), ownerEmail: siblingSubEmail, wbsCode };
    }
  }

  // (d) Hardcoded manual overrides
  const isManualSubOverride = MANUAL_AZURE_OWNER_SUBSCRIPTIONS.some(
    (s) =>
      (cleanSubId && normalizeSubscriptionId(s.id) === cleanSubId) ||
      (normSubName && normalizeDisplayName(s.name) === normSubName)
  );
  if (isManualSubOverride) {
    const overrideEmail = pickBestHumanEmail(MANUAL_AZURE_OWNER_EMAILS);
    if (overrideEmail) {
      return { ownerName: resolveName(overrideEmail), ownerEmail: overrideEmail, wbsCode };
    }
  }

  // Tier 3: Plain-text non-email owner tag
  const plainTagName =
    (rgLower ? dirEntry?.rgOwnerTagNameByRg?.get(rgLower) : null) ||
    dirEntry?.subOwnerTagName ||
    null;
  if (plainTagName) {
    return { ownerName: plainTagName, ownerEmail: null, wbsCode };
  }

  // Tier 4: Azure RBAC Owners (User/Group only, excluding rbacExcludeEmails & generic DLs)
  const excludeRaw =
    params.rbacExcludeEmails !== undefined
      ? params.rbacExcludeEmails
      : process.env.AZURE_RBAC_EXCLUDE_EMAILS || '';
  const excludeSet = new Set(parseEmailSources(excludeRaw));
  const filterRbac = (emails: string[]) => emails.filter((em) => !excludeSet.has(em));

  if (dirEntry) {
    if (rgLower) {
      const rgRbacEmail = pickBestHumanEmail(
        filterRbac(dirEntry.rbacRgOwnerEmailsByRg.get(rgLower) || [])
      );
      if (rgRbacEmail) {
        return { ownerName: resolveName(rgRbacEmail), ownerEmail: rgRbacEmail, wbsCode };
      }
    }
    const subRbacEmail = pickBestHumanEmail(filterRbac(dirEntry.rbacSubOwnerEmails));
    if (subRbacEmail) {
      return { ownerName: resolveName(subRbacEmail), ownerEmail: subRbacEmail, wbsCode };
    }
  }

  return { ownerName: null, ownerEmail: null, wbsCode };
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
          odataType: clean(obj['@odata.type']) || null,
        });
      }
    }
  } catch (err: any) {
    console.warn('[AzureOwnership] Graph principal resolution skipped:', err?.message || err);
  }

  return resolved;
}

interface AzureOwnershipSnapshot {
  byEmail: Map<string, OwnedCloudAccount[]>;
  bySub: Map<string, AzureSubscriptionOwnerEntry>;
}

async function fetchAzureOwnershipSnapshot(): Promise<AzureOwnershipSnapshot> {
  const tenantId = clean(process.env.AZURE_TENANT_ID);
  const clientId = clean(process.env.AZURE_CLIENT_ID);
  const clientSecret = clean(process.env.AZURE_CLIENT_SECRET);
  if (!tenantId || !clientId || !clientSecret) {
    return { byEmail: new Map(), bySub: new Map() };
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

  const normalizedArmSubs = normalizeArmSubs(subs);
  if (normalizedArmSubs.length > 0) {
    armSubsCache = { expiresAt: Date.now() + CACHE_TTL_MS, subs: normalizedArmSubs };
  }

  return {
    byEmail: buildAzureOwnershipIndex(subs, rgs, rbacRows, resolvedPrincipals),
    bySub: buildAzureSubscriptionOwnerDirectory(subs, rgs, rbacRows, resolvedPrincipals),
  };
}

export interface ArmSubscriptionSummary {
  subscriptionId: string;
  name: string;
  state: string;
}

function normalizeArmSubs(subs: RawSubRow[]): ArmSubscriptionSummary[] {
  const seen = new Set<string>();
  const out: ArmSubscriptionSummary[] = [];
  for (const s of subs) {
    const id = normalizeSubscriptionId(s.subscriptionId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      subscriptionId: id,
      name: clean(s.name) || id,
      state: clean(s.state) || 'Enabled',
    });
  }
  return out;
}

async function fetchArmSubscriptionsOnly(): Promise<ArmSubscriptionSummary[]> {
  const tenantId = clean(process.env.AZURE_TENANT_ID);
  const clientId = clean(process.env.AZURE_CLIENT_ID);
  const clientSecret = clean(process.env.AZURE_CLIENT_SECRET);
  if (!tenantId || !clientId || !clientSecret) {
    return [];
  }
  const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
  const rgClient = new ResourceGraphClient(credential);
  const subs = await queryAllPages<RawSubRow>(
    rgClient,
    `ResourceContainers
     | where type =~ 'microsoft.resources/subscriptions'
     | project subscriptionId, name, state = tostring(properties.state)`
  );
  return normalizeArmSubs(subs);
}

// ponytail: single-process in-memory 30m cache; if scaled across multiple server instances,
// persist the resolved snapshot into a SQL Server table instead of process memory.
let azureCache: {
  expiresAt: number;
  snapshot?: AzureOwnershipSnapshot;
  inflight?: Promise<AzureOwnershipSnapshot>;
} = { expiresAt: 0 };

let armSubsCache: {
  expiresAt: number;
  subs?: ArmSubscriptionSummary[];
  inflight?: Promise<ArmSubscriptionSummary[]>;
} = { expiresAt: 0 };

export function clearAzureOwnershipCache(): void {
  azureCache = { expiresAt: 0 };
  armSubsCache = { expiresAt: 0 };
}

export function warmAzureOwnershipCache(): void {
  getAzureOwnershipSnapshot(false).catch(() => {});
}

export async function getAzureArmSubscriptions(
  options?: { forceRefresh?: boolean; timeoutMs?: number }
): Promise<ArmSubscriptionSummary[]> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const timeoutMs = options?.timeoutMs ?? 8000;
  const now = Date.now();
  if (!forceRefresh && armSubsCache.subs && armSubsCache.expiresAt > now) {
    return armSubsCache.subs;
  }

  const startRefresh = (): Promise<ArmSubscriptionSummary[]> => {
    if (armSubsCache.inflight) return armSubsCache.inflight;
    const inflight = fetchArmSubscriptionsOnly()
      .then((subs) => {
        armSubsCache = { expiresAt: Date.now() + CACHE_TTL_MS, subs };
        return subs;
      })
      .catch((err) => {
        console.warn('[AzureOwnership] ARM subscriptions lookup failed:', err?.message || err);
        const fallback = armSubsCache.subs || [];
        armSubsCache = armSubsCache.subs
          ? { expiresAt: Date.now() + 60_000, subs: armSubsCache.subs }
          : { expiresAt: 0 };
        return fallback;
      });
    armSubsCache = { expiresAt: armSubsCache.expiresAt, subs: armSubsCache.subs, inflight };
    return inflight;
  };

  if (!forceRefresh && armSubsCache.subs && armSubsCache.subs.length > 0) {
    startRefresh().catch(() => {});
    return armSubsCache.subs;
  }

  const timeoutPromise = new Promise<ArmSubscriptionSummary[]>((resolve) =>
    setTimeout(() => resolve(armSubsCache.subs || []), timeoutMs)
  );
  return Promise.race([startRefresh(), timeoutPromise]);
}

async function getAzureOwnershipSnapshot(forceRefresh = false): Promise<AzureOwnershipSnapshot> {
  const now = Date.now();
  if (!forceRefresh && azureCache.snapshot && azureCache.expiresAt > now) {
    return azureCache.snapshot;
  }

  const startRefresh = (): Promise<AzureOwnershipSnapshot> => {
    if (azureCache.inflight) return azureCache.inflight;
    const inflight = fetchAzureOwnershipSnapshot()
      .then((snapshot) => {
        azureCache = { expiresAt: Date.now() + CACHE_TTL_MS, snapshot };
        return snapshot;
      })
      .catch((err) => {
        console.warn('[AzureOwnership] Resource Graph refresh failed:', err?.message || err);
        const fallbackSnapshot = azureCache.snapshot || { byEmail: new Map(), bySub: new Map() };
        azureCache = azureCache.snapshot
          ? { expiresAt: Date.now() + 60_000, snapshot: azureCache.snapshot }
          : { expiresAt: 0 };
        return fallbackSnapshot;
      });
    azureCache = { expiresAt: azureCache.expiresAt, snapshot: azureCache.snapshot, inflight };
    return inflight;
  };

  // Stale-while-revalidate: serve cached Azure snapshot immediately and refresh in background
  if (
    !forceRefresh &&
    azureCache.snapshot &&
    (azureCache.snapshot.byEmail.size > 0 || azureCache.snapshot.bySub.size > 0)
  ) {
    startRefresh().catch(() => {});
    return azureCache.snapshot;
  }

  return startRefresh();
}

async function getAzureOwnershipIndex(forceRefresh = false): Promise<Map<string, OwnedCloudAccount[]>> {
  const snapshot = await getAzureOwnershipSnapshot(forceRefresh);
  return snapshot.byEmail;
}

export async function getAzureSubscriptionOwnerDirectory(
  options: boolean | { forceRefresh?: boolean; timeoutMs?: number } = false
): Promise<Map<string, AzureSubscriptionOwnerEntry>> {
  const forceRefresh = typeof options === 'boolean' ? options : Boolean(options?.forceRefresh);
  const timeoutMs = typeof options === 'object' ? options?.timeoutMs : undefined;

  if (
    timeoutMs &&
    !forceRefresh &&
    (!azureCache.snapshot || azureCache.snapshot.bySub.size === 0)
  ) {
    const timeoutPromise = new Promise<Map<string, AzureSubscriptionOwnerEntry>>((resolve) =>
      setTimeout(() => resolve(azureCache.snapshot?.bySub || new Map()), timeoutMs)
    );
    return Promise.race([
      getAzureOwnershipSnapshot(false).then((s) => s.bySub),
      timeoutPromise,
    ]);
  }

  const snapshot = await getAzureOwnershipSnapshot(forceRefresh);
  return snapshot.bySub;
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

// Explicit owner assignments: these users are owners of the listed Azure subscriptions
// (matched by subscription name), in addition to any ownership discovered automatically.
export const MANUAL_AZURE_OWNER_EMAILS = [
  'ashish.jalnapurkar@coforge.com',
  'sharad.patangay@coforge.com',
  'naveen.venkatesh@coforge.com',
  'ajay.v@coforge.com',
  'rupa.1.m@coforge.com',
  'rajaram.karri@coforge.com',
  'sanjaya.kumar@coforge.com',
  'tejaswini.s@coforge.com',
  'naveen.gudapudi@coforge.com',
];
export const MANUAL_AZURE_OWNER_SUBSCRIPTIONS = [
  { id: '242dd8c8-40ae-4f2f-8993-472ec2e05438', name: 'LoanaccelMSB' },
  { id: '201eef49-7632-48f3-815a-d6038fc79755', name: 'Digital Platform team-POC' },
];

function getManualAzureOwnedAccounts(
  aliasSet: Set<string>,
  azureIndex: Map<string, OwnedCloudAccount[]>
): OwnedCloudAccount[] {
  if (!MANUAL_AZURE_OWNER_EMAILS.some((e) => aliasSet.has(e))) return [];

  // Known subscriptions pool: Resource Graph index + local unbudgeted Azure accounts file
  const pool = new Map<string, OwnedCloudAccount>();
  for (const list of azureIndex.values()) {
    for (const acc of list) if (!pool.has(acc.accountId)) pool.set(acc.accountId, acc);
  }
  try {
    const azurePath = path.resolve(__dirname, '../../../data/unbudgeted_azure_accounts.json');
    if (fs.existsSync(azurePath)) {
      const list = JSON.parse(fs.readFileSync(azurePath, 'utf8'));
      if (Array.isArray(list)) {
        for (const item of list) {
          const subId = normalizeSubscriptionId(item.accountId || item.subscriptionId || '');
          if (!subId || pool.has(subId)) continue;
          pool.set(subId, {
            cloudProvider: 'azure',
            accountId: subId,
            accountName: clean(item.accountName || item.subscriptionName) || subId,
            parentAccountId: 'azure-root',
            state: clean(item.status) || 'Enabled',
            ownershipSources: [],
            projectCode: null,
            costCode: null,
          });
        }
      }
    }
  } catch (err: any) {
    console.warn('[Azure Ownership] Manual owner lookup could not read local accounts:', err.message);
  }

  const result: OwnedCloudAccount[] = [];
  for (const sub of MANUAL_AZURE_OWNER_SUBSCRIPTIONS) {
    const subId = normalizeSubscriptionId(sub.id);
    const match = pool.get(subId);
    result.push({
      cloudProvider: 'azure',
      accountId: subId,
      accountName: match?.accountName || sub.name,
      parentAccountId: match?.parentAccountId ?? 'azure-root',
      state: match?.state || 'Enabled',
      ownershipSources: Array.from(new Set([...(match?.ownershipSources || []), 'Manual Assignment'])),
      projectCode: match?.projectCode ?? null,
      costCode: match?.costCode ?? null,
    });
  }
  return result;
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
  for (const acc of getManualAzureOwnedAccounts(aliasSet, azureIndex)) {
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
  if (accounts.length > 1) {
    // Owner of multiple accounts: land on the "My Accounts & Budgets" list showing ALL owned accounts
    redirectUrl = '/newrequest?tab=my-accounts';
  } else if (primaryAccount.cloudProvider === 'aws') {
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
