import { Router, Request, Response } from 'express';
import { prisma } from '../db.ts';
import { getBigQueryClient, resolveBillingTable } from './gcp.ts';

const router = Router();

interface GcpFreshness {
  mode: 'live' | 'demo';
  latestUsageAt: string | null;
  latestExportAt: string | null;
  queriedAt: string;
  schedule: string;
}

const GCP_CACHE_TTL_MS = 5 * 60 * 1000;
let gcpCache: { expiresAt: number; data: GcpFreshness } | null = null;

function toIso(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (typeof val === 'object' && val !== null && 'value' in val) {
    return toIso((val as { value: unknown }).value);
  }
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function maxIso(...values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (!Number.isNaN(ms) && ms > bestMs) {
      bestMs = ms;
      best = v;
    }
  }
  return best;
}

async function fetchGcpFreshness(forceRefresh = false): Promise<GcpFreshness> {
  const now = Date.now();
  if (!forceRefresh && gcpCache && gcpCache.expiresAt > now) {
    return gcpCache.data;
  }

  const queriedAt = new Date().toISOString();
  const bq = getBigQueryClient();
  const dataset = process.env.GCP_BIGQUERY_DATASET;
  const table = bq && dataset ? await resolveBillingTable(bq, dataset) : process.env.GCP_BIGQUERY_BILLING_TABLE;

  if (!bq || !dataset || !table) {
    const demo: GcpFreshness = {
      mode: 'demo',
      latestUsageAt: null,
      latestExportAt: null,
      queriedAt,
      schedule: 'Demo Data',
    };
    gcpCache = { expiresAt: now + 60_000, data: demo };
    return demo;
  }

  try {
    let latestUsageAt: string | null = null;
    let latestExportAt: string | null = null;

    try {
      const [rows] = await bq.query({
        query: `SELECT MAX(usage_start_time) AS max_usage_time, MAX(export_time) AS max_export_time FROM \`${dataset}.${table}\``,
      });
      if (rows && rows.length > 0) {
        latestUsageAt = toIso(rows[0].max_usage_time);
        latestExportAt = toIso(rows[0].max_export_time);
      }
    } catch {
      // Fallback if export_time column is absent in custom table
      const [rows] = await bq.query({
        query: `SELECT MAX(usage_start_time) AS max_usage_time FROM \`${dataset}.${table}\``,
      });
      if (rows && rows.length > 0) {
        latestUsageAt = toIso(rows[0].max_usage_time);
      }
    }

    const live: GcpFreshness = {
      mode: 'live',
      latestUsageAt,
      latestExportAt,
      queriedAt,
      schedule: 'Live (Real-time BigQuery)',
    };
    gcpCache = { expiresAt: now + GCP_CACHE_TTL_MS, data: live };
    return live;
  } catch (err: any) {
    console.warn('[Freshness] GCP BigQuery timestamp lookup failed:', err?.message || err);
    const fallback: GcpFreshness = gcpCache?.data || {
      mode: 'live',
      latestUsageAt: null,
      latestExportAt: null,
      queriedAt,
      schedule: 'Live (Real-time BigQuery)',
    };
    return fallback;
  }
}

router.get('/', async (req: Request, res: Response) => {
  const forceRefresh = req.query.refresh === 'true';

  const gcpTimeout = new Promise<GcpFreshness>((resolve) =>
    setTimeout(
      () =>
        resolve(
          gcpCache?.data || {
            mode: 'live',
            latestUsageAt: null,
            latestExportAt: null,
            queriedAt: new Date().toISOString(),
            schedule: 'Live (Real-time BigQuery)',
          }
        ),
      6000
    )
  );

  const [awsData, azureData, manualBudgetsAt, gcpData] = await Promise.all([
    // AWS freshness per active payer account
    (async () => {
      if (!prisma) return { lastUpdatedAt: null, schedule: 'Daily (Midnight)', accounts: {} as Record<string, any> };
      try {
        const accounts = await prisma.awsAccount.findMany({
          where: { isActive: true },
          orderBy: { id: 'asc' },
        });
        const entries = await Promise.all(
          accounts.map(async (acc) => {
            const latestRun =
              (await prisma!.awsReportRun.findFirst({
                where: { accountId: acc.id, status: 'success' },
                orderBy: { id: 'desc' },
                select: { completedAt: true, startedAt: true, currentMonth: true },
              })) ||
              (await prisma!.awsReportRun.findFirst({
                where: { accountId: acc.id },
                orderBy: { id: 'desc' },
                select: { completedAt: true, startedAt: true, currentMonth: true },
              }));
            const ts = toIso(latestRun?.completedAt || latestRun?.startedAt);
            return [
              acc.configId,
              {
                configId: acc.configId,
                name: acc.name,
                lastUpdatedAt: ts,
                currentMonth: latestRun?.currentMonth || null,
              },
            ] as const;
          })
        );
        const accountsMap: Record<string, any> = {};
        for (const [k, v] of entries) accountsMap[k] = v;
        const lastUpdatedAt = maxIso(...entries.map(([, v]) => v.lastUpdatedAt));
        return {
          lastUpdatedAt,
          schedule: 'Daily (Midnight)',
          accounts: accountsMap,
        };
      } catch (err: any) {
        console.warn('[Freshness] AWS lookup failed:', err?.message || err);
        return { lastUpdatedAt: null, schedule: 'Daily (Midnight)', accounts: {} };
      }
    })(),

    // Azure freshness (Report Run + FOCUS Ingestion + Budgets Sync)
    (async () => {
      if (!prisma) {
        return {
          lastUpdatedAt: null,
          costReportAt: null,
          ingestionAt: null,
          budgetsSyncedAt: null,
          schedule: 'Daily (Midnight)',
        };
      }
      try {
        const [latestSuccessReport, latestAnyReport, latestSuccessIngestion, latestAnyIngestion, budgetSyncAgg] =
          await Promise.all([
            prisma.azureReportRun.findFirst({
              where: { status: 'success' },
              orderBy: { id: 'desc' },
              select: { completedAt: true, startedAt: true },
            }),
            prisma.azureReportRun.findFirst({
              orderBy: { id: 'desc' },
              select: { completedAt: true, startedAt: true },
            }),
            prisma.azureIngestionRun.findFirst({
              where: { status: 'success' },
              orderBy: { id: 'desc' },
              select: { ingestedAt: true },
            }),
            prisma.azureIngestionRun.findFirst({
              orderBy: { id: 'desc' },
              select: { ingestedAt: true },
            }),
            prisma.azureSubscriptionBudget.aggregate({
              _max: { lastSyncedAt: true },
            }),
          ]);
        const latestReport = latestSuccessReport || latestAnyReport;
        const latestIngestion = latestSuccessIngestion || latestAnyIngestion;
        const costReportAt = toIso(latestReport?.completedAt || latestReport?.startedAt);
        const ingestionAt = toIso(latestIngestion?.ingestedAt);
        const budgetsSyncedAt = toIso(budgetSyncAgg?._max?.lastSyncedAt);
        return {
          lastUpdatedAt: maxIso(costReportAt, ingestionAt),
          costReportAt,
          ingestionAt,
          budgetsSyncedAt,
          schedule: 'Daily (Midnight)',
        };
      } catch (err: any) {
        console.warn('[Freshness] Azure lookup failed:', err?.message || err);
        return {
          lastUpdatedAt: null,
          costReportAt: null,
          ingestionAt: null,
          budgetsSyncedAt: null,
          schedule: 'Daily (Midnight)',
        };
      }
    })(),

    // Manual budgets last updated
    (async () => {
      if (!prisma) return null;
      try {
        const delegate = (prisma as any).cloudAccountBudget;
        if (!delegate?.aggregate) return null;
        const agg = await delegate.aggregate({
          _max: { updatedAt: true },
        });
        return toIso(agg?._max?.updatedAt);
      } catch {
        return null;
      }
    })(),

    // GCP live BigQuery freshness
    Promise.race([fetchGcpFreshness(forceRefresh), gcpTimeout]),
  ]);

  res.json({
    aws: awsData,
    azure: azureData,
    gcp: gcpData,
    manualBudgets: { lastUpdatedAt: manualBudgetsAt },
    checkedAt: new Date().toISOString(),
  });
});

export default router;
