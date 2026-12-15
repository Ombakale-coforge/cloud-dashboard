import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientSecretCredential } from '@azure/identity';
import { ResourceGraphClient } from '@azure/arm-resourcegraph';
import { prisma } from '../src/server/db.ts';
import {
  getAzureSubscriptionOwnerDirectory,
  type AzureSubscriptionOwnerEntry,
} from '../src/server/services/accountOwnershipService.ts';
import { getAzureUsdToInrRate } from '../src/utils/azureCurrency.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const XLSX_HELPER = path.join(__dirname, 'json_to_xlsx.py');

type CellValue = string | number | boolean | null | undefined;
type StyledCell = CellValue | { v: CellValue; s: number };

interface SheetSpec {
  name: string;
  freezeRow?: number;
  autoFilter?: boolean;
  colWidths?: number[];
  rows: StyledCell[][];
}

interface RawArmSub {
  subscriptionId: string;
  name: string;
  state?: string | null;
  quotaId?: string | null;
  spendingLimit?: string | null;
  tags?: Record<string, unknown> | null;
}

interface DbSubUsage {
  bareId: string;
  rawSubscriptionId: string;
  subscriptionName: string;
  firstMonth: string;
  lastMonth: string;
  rowCount: number;
  totalCostInr: number;
}

export interface MissingClassification {
  priorityRank: number;
  priorityLabel: string;
  styleIdx: number;
  reason: string;
}

function clean(val: unknown): string {
  return typeof val === 'string' ? val.trim() : val == null ? '' : String(val).trim();
}

export function normalizeSubId(raw?: string | null): string {
  return clean(raw).replace(/^\/?subscriptions\//i, '').replace(/\/+$/, '').toLowerCase();
}

export function simplifyQuota(quotaId?: string | null): string {
  const q = clean(quotaId);
  if (!q) return 'Unknown';
  const map: Array<[RegExp, string]> = [
    [/^EnterpriseAgreement/i, 'EnterpriseAgreement'],
    [/^PayAsYouGo/i, 'PayAsYouGo'],
    [/^MSDNDevTest/i, 'MSDNDevTest'],
    [/^MSDN/i, 'MSDN'],
    [/^FreeTrial/i, 'FreeTrial'],
    [/^Sponsored/i, 'Sponsored'],
    [/^MPN/i, 'MPN'],
    [/^CSP/i, 'CSP'],
  ];
  for (const [re, label] of map) {
    if (re.test(q)) return label;
  }
  return q.replace(/_\d{4}-\d{2}-\d{2}$/, '');
}

export function pickTag(
  tags: Record<string, unknown> | null | undefined,
  keyPattern: RegExp
): string {
  if (!tags || typeof tags !== 'object') return '';
  for (const [k, v] of Object.entries(tags)) {
    const ck = clean(k);
    const cv = clean(v);
    if (ck && cv && keyPattern.test(ck)) return cv;
  }
  return '';
}

export function classifyMissingSubscription(sub: {
  state: string;
  quotaLabel: string;
  resourceCount: number;
}): MissingClassification {
  if (clean(sub.state).toLowerCase() !== 'enabled') {
    return {
      priorityRank: 4,
      priorityLabel: 'P4: Disabled',
      styleIdx: 9,
      reason: `Disabled subscription (${sub.state || 'Unknown'}) in Azure — no active billing`,
    };
  }
  if (sub.resourceCount === 0) {
    return {
      priorityRank: 3,
      priorityLabel: 'P3: Enabled (0 Resources)',
      styleIdx: 8,
      reason:
        sub.quotaLabel === 'EnterpriseAgreement'
          ? 'Enabled EA subscription with 0 deployed resources — no billable usage in FOCUS export'
          : `Enabled non-EA (${sub.quotaLabel}) subscription with 0 deployed resources`,
    };
  }
  if (sub.quotaLabel === 'EnterpriseAgreement') {
    return {
      priorityRank: 1,
      priorityLabel: 'P1: EA Active w/ Resources',
      styleIdx: 6,
      reason:
        'EnterpriseAgreement subscription with active resources — likely under separate EA enrollment or missing from FOCUS export scope',
    };
  }
  return {
    priorityRank: 2,
    priorityLabel: 'P2: Non-EA Active w/ Resources',
    styleIdx: 7,
    reason: `Non-EA offer (${sub.quotaLabel}) — billed outside Coforge Enterprise Agreement FOCUS export`,
  };
}

function formatOwnerEmails(entry?: AzureSubscriptionOwnerEntry): string {
  if (!entry) return '';
  const subLevel = Array.from(
    new Set([...entry.subTagEmails, ...entry.rbacSubOwnerEmails].map((e) => e.trim().toLowerCase()).filter(Boolean))
  );
  const emails =
    subLevel.length > 0
      ? subLevel
      : Array.from(
          new Set(
            [
              ...Array.from(entry.rgTagEmailsByRg.values()).flat(),
              ...Array.from(entry.rbacRgOwnerEmailsByRg.values()).flat(),
            ]
              .map((e) => e.trim().toLowerCase())
              .filter(Boolean)
          )
        );
  if (emails.length <= 8) return emails.join(', ');
  return `${emails.slice(0, 8).join(', ')} (+${emails.length - 8} more)`;
}

async function queryAllArgPages<T>(client: ResourceGraphClient, query: string): Promise<T[]> {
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

function resolveOutputPath(argv: string[]): string {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) {
    return path.resolve(process.cwd(), argv[idx + 1]);
  }
  const dateStr = new Date().toISOString().slice(0, 10);
  return path.join(ROOT_DIR, `Azure_Subscriptions_DB_Gap_Audit_${dateStr}.xlsx`);
}

function writeWorkbookViaPython(sheets: SheetSpec[], outputPath: string): void {
  const pythonBin = process.env.PYTHON_BIN || 'python3';
  const res = spawnSync(pythonBin, [XLSX_HELPER, outputPath], {
    input: JSON.stringify({ sheets }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`json_to_xlsx.py failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
}

async function runAudit(): Promise<void> {
  const tenantId = clean(process.env.AZURE_TENANT_ID);
  const clientId = clean(process.env.AZURE_CLIENT_ID);
  const clientSecret = clean(process.env.AZURE_CLIENT_SECRET);
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('Missing AZURE_TENANT_ID, AZURE_CLIENT_ID, or AZURE_CLIENT_SECRET in environment.');
  }
  if (!prisma) {
    throw new Error('DATABASE_URL not configured / Prisma client not initialized.');
  }

  const outputPath = resolveOutputPath(process.argv.slice(2));
  const fxRate = getAzureUsdToInrRate();

  console.log('1. Querying Azure Resource Graph (subscriptions, resource counts, RG counts, owners)...');
  const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
  const rgClient = new ResourceGraphClient(credential);

  const [armSubs, resourceCountRows, rgCountRows, ownerDirectory] = await Promise.all([
    queryAllArgPages<RawArmSub>(
      rgClient,
      `ResourceContainers
       | where type =~ 'microsoft.resources/subscriptions'
       | project subscriptionId, name, state = tostring(properties.state), quotaId = tostring(properties.subscriptionPolicies.quotaId), spendingLimit = tostring(properties.subscriptionPolicies.spendingLimit), tags`
    ),
    queryAllArgPages<{ subscriptionId: string; resourceCount: number }>(
      rgClient,
      `Resources | summarize resourceCount = count() by subscriptionId`
    ),
    queryAllArgPages<{ subscriptionId: string; rgCount: number }>(
      rgClient,
      `ResourceContainers | where type =~ 'microsoft.resources/subscriptions/resourcegroups' | summarize rgCount = count() by subscriptionId`
    ),
    getAzureSubscriptionOwnerDirectory(true),
  ]);

  const resourceCountMap = new Map<string, number>();
  for (const r of resourceCountRows) {
    const id = normalizeSubId(r.subscriptionId);
    if (id) resourceCountMap.set(id, (resourceCountMap.get(id) || 0) + Number(r.resourceCount || 0));
  }

  const rgCountMap = new Map<string, number>();
  for (const r of rgCountRows) {
    const id = normalizeSubId(r.subscriptionId);
    if (id) rgCountMap.set(id, (rgCountMap.get(id) || 0) + Number(r.rgCount || 0));
  }

  console.log(`   ARM returned ${armSubs.length} subscriptions.`);

  console.log('2. Querying FinOps SQL Server (azure_usage_records, azure_subscription_budgets, cloud_account_budgets)...');
  const [rawDbUsage, armBudgets, manualBudgets] = await Promise.all([
    prisma.$queryRawUnsafe<
      Array<{
        subscription_id: string;
        subscription_name: string | null;
        first_month: string;
        last_month: string;
        row_count: number | bigint;
        total_cost_inr: number | string | null;
      }>
    >(`
      SELECT
        subscription_id,
        MAX(subscription_name) AS subscription_name,
        MIN(usage_month) AS first_month,
        MAX(usage_month) AS last_month,
        COUNT(*) AS row_count,
        SUM(effective_cost) AS total_cost_inr
      FROM azure_usage_records
      WHERE is_duplicate_of_earlier_row = 0
        AND is_superseded_by_later_row = 0
        AND (
          ingestion_run_id IS NULL
          OR ingestion_run_id IN (SELECT id FROM azure_ingestion_runs WHERE status = 'success')
        )
      GROUP BY subscription_id
    `),
    prisma.azureSubscriptionBudget.findMany({
      select: {
        subscriptionId: true,
        subscriptionName: true,
        status: true,
        errorMessage: true,
      },
    }),
    prisma.cloudAccountBudget.findMany({
      where: { cloudProvider: 'azure' },
      select: { accountId: true, accountName: true, isActive: true },
    }),
  ]);

  const dbSubMap = new Map<string, DbSubUsage>();
  for (const row of rawDbUsage) {
    const bareId = normalizeSubId(row.subscription_id);
    if (!bareId || bareId === 'unknown') continue;
    const rowCount = Number(row.row_count || 0);
    const totalCostInr = Number(row.total_cost_inr || 0);
    const existing = dbSubMap.get(bareId);
    if (!existing) {
      dbSubMap.set(bareId, {
        bareId,
        rawSubscriptionId: clean(row.subscription_id),
        subscriptionName: clean(row.subscription_name) || bareId,
        firstMonth: clean(row.first_month),
        lastMonth: clean(row.last_month),
        rowCount,
        totalCostInr,
      });
    } else {
      existing.rowCount += rowCount;
      existing.totalCostInr += totalCostInr;
      if (row.first_month && (!existing.firstMonth || row.first_month < existing.firstMonth)) {
        existing.firstMonth = clean(row.first_month);
      }
      if (row.last_month && (!existing.lastMonth || row.last_month > existing.lastMonth)) {
        existing.lastMonth = clean(row.last_month);
      }
      if (existing.subscriptionName === bareId && clean(row.subscription_name)) {
        existing.subscriptionName = clean(row.subscription_name);
      }
    }
  }

  const armBudgetStatusBySub = new Map<string, { status: string; errorMessage: string }>();
  for (const b of armBudgets) {
    const bareId = normalizeSubId(b.subscriptionId);
    if (!bareId) continue;
    const prev = armBudgetStatusBySub.get(bareId);
    if (!prev || (prev.status !== 'BUDGETED' && b.status === 'BUDGETED')) {
      armBudgetStatusBySub.set(bareId, {
        status: b.status,
        errorMessage: clean(b.errorMessage),
      });
    }
  }

  const manualBudgetIds = new Set<string>();
  const manualBudgetNames = new Set<string>();
  for (const m of manualBudgets) {
    const id = normalizeSubId(m.accountId);
    if (id) manualBudgetIds.add(id);
    const nm = clean(m.accountName).toLowerCase();
    if (nm) manualBudgetNames.add(nm);
  }

  const hasManualBudget = (bareId: string, ...names: Array<string | undefined>): boolean => {
    if (manualBudgetIds.has(bareId)) return true;
    return names.some((n) => {
      const k = clean(n).toLowerCase();
      return Boolean(k && manualBudgetNames.has(k));
    });
  };

  console.log(`   DB returned ${dbSubMap.size} unique billed subscriptions.`);

  const WBS_RE = /^(project[\s_]*code|wbs([\s_]*code)?)$/i;
  const CC_RE = /^(cost[\s_]*(center|centre|code)([\s_]*code)?|cc([\s_]*code)?)$/i;

  interface EnrichedArmRow {
    bareId: string;
    armName: string;
    state: string;
    quotaLabel: string;
    spendingLimit: string;
    resourceCount: number;
    rgCount: number;
    ownerEmails: string;
    wbsCode: string;
    costCenter: string;
    armBudgetStatus: string;
    hasManual: boolean;
    inDb: boolean;
    dbUsage?: DbSubUsage;
    classification?: MissingClassification;
  }

  const armRows: EnrichedArmRow[] = armSubs.map((s) => {
    const bareId = normalizeSubId(s.subscriptionId);
    const armName = clean(s.name) || bareId;
    const state = clean(s.state) || 'Unknown';
    const quotaLabel = simplifyQuota(s.quotaId);
    const spendingLimit = clean(s.spendingLimit) || 'Unknown';
    const resourceCount = resourceCountMap.get(bareId) || 0;
    const rgCount = rgCountMap.get(bareId) || 0;
    const ownerEmails = formatOwnerEmails(ownerDirectory.get(bareId));
    const wbsCode = pickTag(s.tags, WBS_RE);
    const costCenter = pickTag(s.tags, CC_RE);
    const dbUsage = dbSubMap.get(bareId);
    const armBudget = armBudgetStatusBySub.get(bareId);
    const armBudgetStatus = armBudget ? armBudget.status : 'None';
    const hasManual = hasManualBudget(bareId, armName, dbUsage?.subscriptionName);

    const inDb = Boolean(dbUsage);
    const classification = inDb
      ? undefined
      : classifyMissingSubscription({ state, quotaLabel, resourceCount });

    return {
      bareId,
      armName,
      state,
      quotaLabel,
      spendingLimit,
      resourceCount,
      rgCount,
      ownerEmails,
      wbsCode,
      costCenter,
      armBudgetStatus,
      hasManual,
      inDb,
      dbUsage,
      classification,
    };
  });

  const armBareIdSet = new Set(armRows.map((r) => r.bareId));
  const matchedRows = armRows.filter((r) => r.inDb);
  const missingRows = armRows
    .filter((r) => !r.inDb)
    .sort(
      (a, b) =>
        a.classification!.priorityRank - b.classification!.priorityRank ||
        b.resourceCount - a.resourceCount ||
        a.armName.localeCompare(b.armName)
    );

  const dbOnlyRows = Array.from(dbSubMap.values())
    .filter((d) => !armBareIdSet.has(d.bareId))
    .sort((a, b) => b.totalCostInr - a.totalCostInr);

  assert.equal(
    matchedRows.length + missingRows.length,
    armRows.length,
    'Reconciliation error: matched + missing !== total ARM'
  );
  assert.equal(
    matchedRows.length + dbOnlyRows.length,
    dbSubMap.size,
    'Reconciliation error: matched + dbOnly !== total DB'
  );

  const p1Rows = missingRows.filter((r) => r.classification!.priorityRank === 1);
  const p2Rows = missingRows.filter((r) => r.classification!.priorityRank === 2);
  const p3Rows = missingRows.filter((r) => r.classification!.priorityRank === 3);
  const p4Rows = missingRows.filter((r) => r.classification!.priorityRank === 4);

  const totalArmEnabled = armRows.filter((r) => r.state.toLowerCase() === 'enabled').length;
  const totalArmDisabled = armRows.length - totalArmEnabled;

  // Quota breakdown table
  const quotaStats = new Map<
    string,
    { total: number; inDb: number; missing: number; p1: number; p2: number; p3: number; p4: number }
  >();
  for (const r of armRows) {
    const q = quotaStats.get(r.quotaLabel) || {
      total: 0,
      inDb: 0,
      missing: 0,
      p1: 0,
      p2: 0,
      p3: 0,
      p4: 0,
    };
    q.total += 1;
    if (r.inDb) {
      q.inDb += 1;
    } else {
      q.missing += 1;
      const rank = r.classification!.priorityRank;
      if (rank === 1) q.p1 += 1;
      else if (rank === 2) q.p2 += 1;
      else if (rank === 3) q.p3 += 1;
      else q.p4 += 1;
    }
    quotaStats.set(r.quotaLabel, q);
  }
  const sortedQuotas = Array.from(quotaStats.entries()).sort((a, b) => b[1].total - a[1].total);

  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const totalDbSpendInr = Array.from(dbSubMap.values()).reduce((s, d) => s + d.totalCostInr, 0);
  const totalDbSpendUsd = totalDbSpendInr / fxRate;

  // Sheet 1: Executive Summary
  const execRows: StyledCell[][] = [
    [{ v: 'Azure Subscriptions: ARM Resource Graph vs. FinOps Billing DB Gap Audit', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }],
    ['Generated At', nowIso, '', 'FX Rate Applied', `1 USD = ₹${fxRate}`, '', 'Scope', 'Entra Tenant ARM vs. azure_usage_records'],
    [],
    [{ v: '1. Reconciliation Scorecard', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }],
    [{ v: 'Category', s: 1 }, { v: 'Count', s: 1 }, { v: 'Notes', s: 1 }],
    [{ v: 'Total Subscriptions in Azure Resource Graph (Tenant)', s: 11 }, { v: armRows.length, s: 12 }, `${totalArmEnabled} Enabled, ${totalArmDisabled} Disabled`],
    [{ v: 'Matched in FinOps Billing DB (azure_usage_records)', s: 10 }, { v: matchedRows.length, s: 12 }, 'Present in both Entra Tenant ARM and FOCUS billing DB'],
    [{ v: 'Missing from FinOps Billing DB (Total Gap)', s: 6 }, { v: missingRows.length, s: 12 }, 'Visible in Azure Resource Graph, 0 rows in azure_usage_records'],
    [{ v: '  • P1: EnterpriseAgreement — Enabled w/ Live Resources', s: 6 }, { v: p1Rows.length, s: 2 }, 'Highest priority: active EA subscriptions absent from our FOCUS billing export'],
    [{ v: '  • P2: Non-EA Offer — Enabled w/ Live Resources', s: 7 }, { v: p2Rows.length, s: 2 }, 'PayAsYouGo / MSDN / MSDNDevTest / FreeTrial / Sponsored / MPN (outside EA FOCUS export)'],
    [{ v: '  • P3: Enabled with 0 Deployed Resources', s: 8 }, { v: p3Rows.length, s: 2 }, 'Zero resources in ARM (e.g., DP - Copasys - US) — genuinely $0 spend'],
    [{ v: '  • P4: Disabled Subscriptions', s: 9 }, { v: p4Rows.length, s: 2 }, 'Disabled in Azure — no active usage'],
    [],
    [{ v: 'In FinOps DB Only (Cross-Tenant Subscriptions)', s: 11 }, { v: dbOnlyRows.length, s: 12 }, 'Billed under Coforge EA FOCUS export, hosted in another Entra tenant'],
    [{ v: 'Total Unique Subscriptions in FinOps Billing DB', s: 11 }, { v: dbSubMap.size, s: 12 }, `${matchedRows.length} Tenant ARM + ${dbOnlyRows.length} Cross-Tenant`],
    [{ v: 'Total Recorded FinOps DB Spend (All Months)', s: 11 }, { v: Math.round(totalDbSpendUsd * 100) / 100, s: 13 }, `₹${totalDbSpendInr.toLocaleString('en-IN', { maximumFractionDigits: 2 })} INR`],
    [],
    [{ v: '2. Breakdown by Azure Offer / Quota Type (ARM)', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }],
    [
      { v: 'Offer / Quota Type', s: 1 },
      { v: 'Total ARM', s: 1 },
      { v: 'In Billing DB', s: 1 },
      { v: 'Missing Total', s: 1 },
      { v: 'P1: EA Active w/ Res', s: 1 },
      { v: 'P2: Non-EA Active w/ Res', s: 1 },
      { v: 'P3: Enabled (0 Res)', s: 1 },
      { v: 'P4: Disabled', s: 1 },
    ],
    ...sortedQuotas.map(([quota, q]): StyledCell[] => [
      quota,
      { v: q.total, s: 2 },
      { v: q.inDb, s: 2 },
      { v: q.missing, s: 2 },
      { v: q.p1, s: q.p1 > 0 ? 6 : 2 },
      { v: q.p2, s: 2 },
      { v: q.p3, s: 2 },
      { v: q.p4, s: 2 },
    ]),
    [
      { v: 'Total', s: 11 },
      { v: armRows.length, s: 12 },
      { v: matchedRows.length, s: 12 },
      { v: missingRows.length, s: 12 },
      { v: p1Rows.length, s: 12 },
      { v: p2Rows.length, s: 12 },
      { v: p3Rows.length, s: 12 },
      { v: p4Rows.length, s: 12 },
    ],
    [],
    [{ v: '3. Key Takeaways for Management', s: 5 }, { v: '', s: 5 }, { v: '', s: 5 }],
    ['Priority 1 (EA w/ Resources)', { v: p1Rows.length, s: 6 }, 'Active EnterpriseAgreement subscriptions missing from the FOCUS export — verify whether they belong to another EA billing enrollment or need FOCUS export onboarding.'],
    ['Non-EA Offers Outside Scope', { v: p2Rows.length, s: 7 }, 'Active MSDN, Pay-As-You-Go, Dev/Test, Free Trial, and Sponsored subscriptions are not included in the Coforge EA FOCUS export by design.'],
    ['Empty / Zero-Spend Subs', { v: p3Rows.length, s: 8 }, 'Enabled subscriptions with 0 Azure resources (such as DP - Copasys - US) generate $0 usage and therefore produce no FOCUS billing lines.'],
    ['Cross-Tenant Billed Subs', { v: dbOnlyRows.length, s: 11 }, 'Billed in Coforge EA FOCUS export (e.g., COPASYS -SMARTPROP), but hosted in an external Entra tenant so Resource Graph / ARM budgets cannot inspect them directly.'],
  ];

  // Sheet 2: Missing from DB
  const missingHeaders: StyledCell[] = [
    'Priority',
    'Subscription Name',
    'Subscription ID',
    'ARM State',
    'Offer / Quota Type',
    'Spending Limit',
    'Resource Count',
    'RG Count',
    'Owner Email(s)',
    'WBS / Project Code',
    'Cost Center',
    'ARM Budget Sync Status',
    'In Manual Budgets',
    'Likely Reason Missing',
  ].map((h) => ({ v: h, s: 1 }));

  const missingSheetRows: StyledCell[][] = [
    missingHeaders,
    ...missingRows.map((r): StyledCell[] => [
      { v: r.classification!.priorityLabel, s: r.classification!.styleIdx },
      r.armName,
      r.bareId,
      r.state,
      r.quotaLabel,
      r.spendingLimit,
      { v: r.resourceCount, s: 2 },
      { v: r.rgCount, s: 2 },
      r.ownerEmails,
      r.wbsCode,
      r.costCenter,
      r.armBudgetStatus,
      r.hasManual ? 'Yes' : 'No',
      r.classification!.reason,
    ]),
  ];

  // Sheet 3: All ARM Subscriptions
  const allArmSorted = [...armRows].sort((a, b) => {
    if (a.inDb !== b.inDb) return a.inDb ? -1 : 1;
    if (a.inDb && b.inDb) {
      return (b.dbUsage?.totalCostInr || 0) - (a.dbUsage?.totalCostInr || 0);
    }
    return (
      a.classification!.priorityRank - b.classification!.priorityRank ||
      b.resourceCount - a.resourceCount ||
      a.armName.localeCompare(b.armName)
    );
  });

  const allArmHeaders: StyledCell[] = [
    'In Billing DB',
    'Priority / Status',
    'Subscription Name (ARM)',
    'DB Subscription Name (FOCUS)',
    'Name Mismatch',
    'Subscription ID',
    'ARM State',
    'Offer / Quota Type',
    'Resource Count',
    'RG Count',
    'Owner Email(s)',
    'WBS / Project Code',
    'Cost Center',
    'DB First Month',
    'DB Last Month',
    'DB Usage Rows',
    'Total DB Spend (INR)',
    'Total DB Spend (USD)',
    'Likely Reason / Notes',
  ].map((h) => ({ v: h, s: 1 }));

  const allArmSheetRows: StyledCell[][] = [
    allArmHeaders,
    ...allArmSorted.map((r): StyledCell[] => {
      const dbName = r.dbUsage?.subscriptionName || '';
      const mismatch = r.inDb && dbName && dbName.toLowerCase() !== r.armName.toLowerCase();
      return [
        r.inDb ? { v: 'Yes', s: 10 } : { v: 'No', s: r.classification!.styleIdx },
        r.inDb ? { v: 'In Billing DB', s: 10 } : { v: r.classification!.priorityLabel, s: r.classification!.styleIdx },
        r.armName,
        dbName,
        mismatch ? 'Yes' : r.inDb ? 'No' : '',
        r.bareId,
        r.state,
        r.quotaLabel,
        { v: r.resourceCount, s: 2 },
        { v: r.rgCount, s: 2 },
        r.ownerEmails,
        r.wbsCode,
        r.costCenter,
        r.dbUsage?.firstMonth || '',
        r.dbUsage?.lastMonth || '',
        r.dbUsage ? { v: r.dbUsage.rowCount, s: 2 } : '',
        r.dbUsage ? { v: Math.round(r.dbUsage.totalCostInr * 100) / 100, s: 3 } : '',
        r.dbUsage ? { v: Math.round((r.dbUsage.totalCostInr / fxRate) * 100) / 100, s: 4 } : '',
        r.inDb ? 'Present in FinOps FOCUS billing DB' : r.classification!.reason,
      ];
    }),
  ];

  // Sheet 4: In DB Only - Cross Tenant
  const dbOnlyHeaders: StyledCell[] = [
    'Subscription Name (FOCUS)',
    'Subscription ID',
    'DB First Month',
    'DB Last Month',
    'DB Usage Rows',
    'Total DB Spend (INR)',
    'Total DB Spend (USD)',
    'ARM Budget Sync Status',
    'In Manual Budgets',
    'Notes / Error',
  ].map((h) => ({ v: h, s: 1 }));

  const dbOnlySheetRows: StyledCell[][] = [
    dbOnlyHeaders,
    ...dbOnlyRows.map((d): StyledCell[] => {
      const bud = armBudgetStatusBySub.get(d.bareId);
      const hasManual = hasManualBudget(d.bareId, d.subscriptionName);
      return [
        d.subscriptionName,
        d.bareId,
        d.firstMonth,
        d.lastMonth,
        { v: d.rowCount, s: 2 },
        { v: Math.round(d.totalCostInr * 100) / 100, s: 3 },
        { v: Math.round((d.totalCostInr / fxRate) * 100) / 100, s: 4 },
        bud?.status || 'None',
        hasManual ? 'Yes' : 'No',
        bud?.errorMessage || 'Billed in Coforge EA FOCUS export; subscription lives in another Entra tenant',
      ];
    }),
  ];

  const sheets: SheetSpec[] = [
    {
      name: 'Executive Summary',
      freezeRow: 0,
      autoFilter: false,
      colWidths: [48, 18, 42, 18, 22, 18, 18, 36],
      rows: execRows,
    },
    {
      name: `Missing from DB (${missingRows.length})`,
      freezeRow: 1,
      autoFilter: true,
      colWidths: [28, 36, 38, 12, 22, 14, 14, 10, 38, 18, 16, 20, 16, 52],
      rows: missingSheetRows,
    },
    {
      name: `All ARM Subs (${armRows.length})`,
      freezeRow: 1,
      autoFilter: true,
      colWidths: [14, 28, 36, 36, 14, 38, 12, 22, 14, 10, 38, 18, 16, 14, 14, 14, 20, 18, 48],
      rows: allArmSheetRows,
    },
    {
      name: `DB Only Cross-Tenant (${dbOnlyRows.length})`,
      freezeRow: 1,
      autoFilter: true,
      colWidths: [36, 38, 14, 14, 14, 20, 18, 22, 16, 54],
      rows: dbOnlySheetRows,
    },
  ];

  console.log(`3. Writing Excel workbook -> ${outputPath}`);
  writeWorkbookViaPython(sheets, outputPath);

  console.log('\n=== Azure ARM vs. FinOps DB Audit Summary ===');
  console.log(`Total ARM Subscriptions:      ${armRows.length} (${totalArmEnabled} Enabled, ${totalArmDisabled} Disabled)`);
  console.log(`Matched in FinOps DB:         ${matchedRows.length}`);
  console.log(`Missing from FinOps DB:       ${missingRows.length}`);
  console.log(`  - P1 (EA w/ Resources):     ${p1Rows.length}`);
  console.log(`  - P2 (Non-EA w/ Resources): ${p2Rows.length}`);
  console.log(`  - P3 (Enabled, 0 Res):      ${p3Rows.length}`);
  console.log(`  - P4 (Disabled):            ${p4Rows.length}`);
  console.log(`In DB Only (Cross-Tenant):    ${dbOnlyRows.length} (Total Unique DB = ${dbSubMap.size})`);
  console.log(`Excel Report Path:            ${outputPath}`);
}

function runSelfCheck(): void {
  assert.equal(normalizeSubId('/subscriptions/CC189529-847D-4BDC-9E2F-16475F5E0228/'), 'cc189529-847d-4bdc-9e2f-16475f5e0228');
  assert.equal(normalizeSubId('cc189529-847d-4bdc-9e2f-16475f5e0228'), 'cc189529-847d-4bdc-9e2f-16475f5e0228');

  assert.equal(simplifyQuota('EnterpriseAgreement_2014-09-01'), 'EnterpriseAgreement');
  assert.equal(simplifyQuota('PayAsYouGo_2014-09-01'), 'PayAsYouGo');
  assert.equal(simplifyQuota('MSDNDevTest_2014-09-01'), 'MSDNDevTest');
  assert.equal(simplifyQuota('MSDN_2014-09-01'), 'MSDN');
  assert.equal(simplifyQuota('FreeTrial_2014-09-01'), 'FreeTrial');
  assert.equal(simplifyQuota(null), 'Unknown');

  assert.equal(
    classifyMissingSubscription({ state: 'Enabled', quotaLabel: 'EnterpriseAgreement', resourceCount: 5 }).priorityRank,
    1
  );
  assert.equal(
    classifyMissingSubscription({ state: 'Enabled', quotaLabel: 'PayAsYouGo', resourceCount: 3 }).priorityRank,
    2
  );
  assert.equal(
    classifyMissingSubscription({ state: 'Enabled', quotaLabel: 'EnterpriseAgreement', resourceCount: 0 }).priorityRank,
    3
  );
  assert.equal(
    classifyMissingSubscription({ state: 'Disabled', quotaLabel: 'EnterpriseAgreement', resourceCount: 10 }).priorityRank,
    4
  );

  assert.equal(pickTag({ wbs: '12509-1', CC: '83116075' }, /^(project[\s_]*code|wbs([\s_]*code)?)$/i), '12509-1');
  assert.equal(pickTag({ wbs: '12509-1', CC: '83116075' }, /^(cost[\s_]*(center|centre|code)([\s_]*code)?|cc([\s_]*code)?)$/i), '83116075');

  const tmpOut = path.join('/tmp', `audit_self_check_${process.pid}.xlsx`);
  try {
    writeWorkbookViaPython(
      [
        {
          name: 'Summary & Check',
          freezeRow: 1,
          autoFilter: true,
          rows: [
            [{ v: 'Name', s: 1 }, { v: 'Count', s: 1 }, { v: 'Cost', s: 1 }],
            ['DP - Copasys\u0007 - US', { v: 0, s: 2 }, { v: 123.45, s: 4 }],
          ],
        },
      ],
      tmpOut
    );
    assert.equal(fs.existsSync(tmpOut), true, 'Expected temp xlsx file to be created');
    assert.ok(fs.statSync(tmpOut).size > 500, 'Expected non-empty xlsx output');
  } finally {
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }

  console.log('✓ audit-azure-arm-vs-db self-check passed.');
}

if (process.argv.includes('--self-check')) {
  runSelfCheck();
  process.exit(0);
} else {
  runAudit()
    .then(async () => {
      await prisma?.$disconnect?.();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('✗ Audit failed:', err);
      await prisma?.$disconnect?.().catch(() => {});
      process.exit(1);
    });
}
