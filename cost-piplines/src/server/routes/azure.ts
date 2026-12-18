import { Router, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../db.ts';
import { categorizeAzureService } from './azure-categories.ts';
import {
  getAzureArmSubscriptions,
  getAzureSubscriptionOwnerDirectory,
  resolveAzureOwnerDisplay,
  type ArmSubscriptionSummary,
  type AzureSubscriptionOwnerEntry,
} from '../services/accountOwnershipService.ts';

function stripSubPrefix(v?: string | null): string {
  return (v || '').trim().replace(/^\/?subscriptions\//i, '').replace(/\/+$/, '').toLowerCase();
}

function mapArmStateToStatus(state?: string | null): 'ACTIVE' | 'SUSPENDED' {
  return (state || '').trim().toLowerCase() === 'enabled' ? 'ACTIVE' : 'SUSPENDED';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = Router();
let isBudgetSyncRunning = false;

const ACTIVE_USAGE_WHERE = {
  isDuplicateOfEarlierRow: false,
  isSupersededByLaterRow: false,
  OR: [{ ingestionRunId: null }, { ingestionRun: { status: 'success' } }],
};

export function buildAzureSubscriptionUsageWhere(
  subscriptionId: string,
  subscriptionName?: string | null
) {
  const rawId = (subscriptionId || '').trim();
  const bareId = rawId.replace(/^\/?subscriptions\//i, '').trim();
  const prefixedId = bareId && !/^sub-\d+$/i.test(bareId) ? `/subscriptions/${bareId}` : '';
  const idVariants = [...new Set([rawId, bareId, prefixedId].filter(Boolean))];
  const name = (subscriptionName || '').trim();

  const matchClauses: Array<Record<string, string>> = idVariants.map((id) => ({
    subscriptionId: id,
  }));
  if (name) {
    matchClauses.push({ subscriptionName: name });
  }

  return {
    isDuplicateOfEarlierRow: false,
    isSupersededByLaterRow: false,
    AND: [
      { OR: matchClauses },
      { OR: ACTIVE_USAGE_WHERE.OR },
    ],
  };
}

function normKey(v?: string | null): string {
  return (v || '').trim().toLowerCase();
}

function getLatestMonth(rows: Array<{ month: string }>): string {
  const months = [...new Set(rows.map((r) => r.month).filter(Boolean))].sort();
  return months[months.length - 1] || '';
}

export function normalizeMonthlyBudgetLimit(amount: number, timeGrain?: string | null): number {
  const grain = (timeGrain || 'Monthly').trim().toLowerCase();
  if (grain === 'annually' || grain === 'annual') return amount / 12;
  if (grain === 'quarterly') return amount / 3;
  return amount;
}

export function isActiveBudget(
  b: { status: string; endDate?: Date | null; amount?: any; category?: string | null },
  now = new Date()
): boolean {
  return (
    b.status === 'BUDGETED' &&
    Number(b.amount || 0) > 0 &&
    (!b.endDate || new Date(b.endDate) >= now) &&
    (!b.category || b.category.trim().toLowerCase() === 'cost')
  );
}

export function resolveBudgetSpend(
  b: {
    subscriptionId: string;
    subscriptionName?: string | null;
    scopeType?: string | null;
    resourceGroup?: string | null;
    azureCurrentSpend?: any;
    lastSyncedAt?: Date | string | null;
  },
  ctx: {
    effectiveMonth: string;
    subSpendMap: Map<string, number>;
    rgSpendMap: Map<string, number>;
  }
): number {
  const syncMonth = b.lastSyncedAt ? new Date(b.lastSyncedAt).toISOString().slice(0, 7) : '';
  if (
    ctx.effectiveMonth &&
    syncMonth === ctx.effectiveMonth &&
    b.azureCurrentSpend !== null &&
    b.azureCurrentSpend !== undefined
  ) {
    return Number(b.azureCurrentSpend);
  }
  if (b.scopeType === 'RESOURCE_GROUP' && b.resourceGroup) {
    const rg = normKey(b.resourceGroup);
    return (
      ctx.rgSpendMap.get(`${normKey(b.subscriptionName)}|${rg}`) ??
      ctx.rgSpendMap.get(`${normKey(b.subscriptionId)}|${rg}`) ??
      0
    );
  }
  return (
    ctx.subSpendMap.get(normKey(b.subscriptionId)) ??
    ctx.subSpendMap.get(normKey(b.subscriptionName)) ??
    0
  );
}

// Compute subscription-level total budget without double-counting RG sub-budgets or stacking Annual+Monthly caps on one sub
export function computeSubscriptionLevelTotalBudget<
  T extends {
    subscriptionId: string;
    scopeType?: string | null;
    amount?: any;
    timeGrain?: string | null;
    endDate?: Date | null;
    status: string;
    category?: string | null;
  },
>(budgets: T[], now = new Date()): number {
  const bySub = new Map<string, Array<{ amount: number; isMonthly: boolean }>>();
  for (const b of budgets) {
    if (!isActiveBudget(b, now) || b.scopeType === 'RESOURCE_GROUP') continue;
    const subKey = normKey(b.subscriptionId);
    const list = bySub.get(subKey) || [];
    list.push({
      amount: Number(b.amount || 0),
      isMonthly: (b.timeGrain || 'Monthly').trim().toLowerCase() === 'monthly',
    });
    bySub.set(subKey, list);
  }

  let total = 0;
  for (const list of bySub.values()) {
    const monthly = list.filter((x) => x.isMonthly).map((x) => x.amount);
    total += monthly.length > 0 ? Math.max(...monthly) : Math.max(...list.map((x) => x.amount));
  }
  return total;
}

// ponytail: azure_subscription_budgets has no scope/RG/tag filter metadata, so rolling up to the highest monthly-normalized active cap per subscription avoids multiplying whole-subscription spend across N sub-budgets until scope-level matching is added.
export function rollUpActiveBudgetsBySubscription<
  T extends {
    subscriptionId: string;
    subscriptionName?: string | null;
    budgetName?: string | null;
    amount?: any;
    timeGrain?: string | null;
    endDate?: Date | null;
    status: string;
    errorMessage?: string | null;
  },
>(budgets: T[], now = new Date()) {
  const grouped = new Map<
    string,
    {
      subscriptionId: string;
      subscriptionName: string | null;
      primaryBudgetName: string;
      monthlyLimit: number;
      budgetCount: number;
      status: string;
      errorMessage: string | null;
    }
  >();

  for (const b of budgets) {
    if (!isActiveBudget(b, now)) continue;
    const monthlyLimit = normalizeMonthlyBudgetLimit(Number(b.amount || 0), b.timeGrain);
    const key = normKey(b.subscriptionId);
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        subscriptionId: b.subscriptionId,
        subscriptionName: b.subscriptionName ?? null,
        primaryBudgetName: b.budgetName || 'Default Budget',
        monthlyLimit,
        budgetCount: 1,
        status: b.status,
        errorMessage: b.errorMessage ?? null,
      });
    } else {
      existing.budgetCount += 1;
      if (!existing.subscriptionName && b.subscriptionName) {
        existing.subscriptionName = b.subscriptionName;
      }
      if (monthlyLimit > existing.monthlyLimit) {
        existing.monthlyLimit = monthlyLimit;
        existing.primaryBudgetName = b.budgetName || existing.primaryBudgetName;
      }
    }
  }

  return Array.from(grouped.values()).map((entry) => ({
    ...entry,
    budgetName:
      entry.budgetCount > 1
        ? `${entry.primaryBudgetName} (+${entry.budgetCount - 1} more)`
        : entry.primaryBudgetName,
  }));
}

async function getLatestAzureReportRun() {
  if (!prisma) return null;
  const latestRun = await prisma.azureReportRun.findFirst({
    where: { status: 'success' },
    orderBy: { id: 'desc' },
  });
  if (latestRun) return latestRun;
  return await prisma.azureReportRun.findFirst({
    orderBy: { id: 'desc' },
  });
}

// 1. Get Azure accounts / subscriptions
router.get('/accounts', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED', message: 'SQL Server connection not initialized.' });
    }
    const latestRun = await getLatestAzureReportRun();
    if (latestRun) {
      const subscriptions = await prisma.azureReportBySubscription.findMany({
        where: { reportRunId: latestRun.id },
        distinct: ['subscription'],
        orderBy: { cost: 'desc' },
      });
      if (subscriptions.length > 0) {
        const formatted = subscriptions.map((s, idx) => ({
          id: `account-${idx + 1}`,
          name: s.subscription,
          accountId: s.subscription,
          accountName: s.subscription,
          path: idx === 0 ? '/data/azure' : `/data/azure/accounts/account-${idx + 1}`,
        }));
        return res.json(formatted);
      }
    }
    // Fallback default
    res.json([
      {
        id: 'account-1',
        name: 'Coforge Global IT (da60cf86-4c9b-4a5c-b60d-ffcfff067740)',
        accountId: 'da60cf86-4c9b-4a5c-b60d-ffcfff067740',
        accountName: 'Coforge Global IT',
        path: '/data/azure',
      },
    ]);
  } catch (err: any) {
    console.error('Error fetching Azure accounts:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 7b. Trigger live Azure Budgets synchronization
router.post('/budgets/sync', async (_req: Request, res: Response) => {
  if (isBudgetSyncRunning) {
    return res.status(409).json({
      ok: false,
      error: 'SYNC_IN_PROGRESS',
      message: 'Azure budget synchronization is already running.',
    });
  }

  isBudgetSyncRunning = true;
  try {
    const { syncAzureBudgets } = await import('../../fetch_data/sync-azure-budgets.ts');
    const result = await syncAzureBudgets();
    return res.json({ ok: true, ...result });
  } catch (err: any) {
    console.error('Error syncing Azure budgets:', err);
    return res.status(500).json({ ok: false, error: 'SYNC_FAILED', message: err.message });
  } finally {
    isBudgetSyncRunning = false;
  }
});

// 8. Dynamic Azure Dataset endpoint (returns data shaped for dashboard components)
router.get('/dataset/:filename', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }

    const rawFilename = req.params.filename || '';
    const cleanFilename = rawFilename
      .toLowerCase()
      .replace(/\.csv$/, '')
      .replace(/\.json$/, '');
    const normalized = cleanFilename.replace(/^(azure_usage_|azure_)/, '');
    const targetMonth = req.query.month ? String(req.query.month).trim() : null;

    const latestRun = await getLatestAzureReportRun();
    if (!latestRun) {
      return res.status(404).json({ error: 'NO_AZURE_RUN_FOUND' });
    }

    const reportRunId = latestRun.id;

    switch (normalized) {
      case 'monthly_totals':
      case 'monthly_totals_last_6_months': {
        const records = await prisma.azureReportMonthlyTotals.findMany({
          where: { reportRunId },
          orderBy: { month: 'asc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          'Total Cost': Number(r.totalCost),
        }));
        return res.json(mapped);
      }

      case 'kpis_by_month': {
        const records = await prisma.azureReportKpisByMonth.findMany({
          where: { reportRunId },
          orderBy: { month: 'asc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          'Total Cost': Number(r.totalCost),
          'Top Subscription': r.topSubscription || '',
          'Top Subscription Cost': r.topSubscriptionCost !== null ? Number(r.topSubscriptionCost) : '',
          'Top Customer': r.topSubscription || '',
          'Top Customer Cost': r.topSubscriptionCost !== null ? Number(r.topSubscriptionCost) : '',
          'Top Service': r.topService || '',
          'Top Service Cost': r.topServiceCost !== null ? Number(r.topServiceCost) : '',
          'Top Product': r.topService || '',
          'Top Product Cost': r.topServiceCost !== null ? Number(r.topServiceCost) : '',
          Subscriptions: r.subscriptions,
          'Resource Groups': r.resourceGroups,
        }));
        return res.json(mapped);
      }

      case 'mom_change': {
        const records = await prisma.azureReportMomChange.findMany({
          where: { reportRunId },
          orderBy: { month: 'asc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          'Total Cost': Number(r.totalCost),
          'Previous Month Cost': r.previousMonthCost !== null ? Number(r.previousMonthCost) : '',
          'MoM % Change': r.momPercentChange !== null ? Number(r.momPercentChange) : '',
        }));
        return res.json(mapped);
      }

      case 'by_service': {
        const records = await prisma.azureReportByService.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          ConsumedService: r.consumedService,
          Service: r.consumedService,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'by_subscription': {
        const records = await prisma.azureReportBySubscription.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          Subscription: r.subscription,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'top_resources': {
        const records = await prisma.azureReportTopResources.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          ResourceName: r.resourceName,
          ResourceGroup: r.resourceGroup,
          Service: r.service,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'by_pricing_model': {
        const records = await prisma.azureReportByPricingModel.findMany({
          where: { reportRunId },
          orderBy: [{ month: 'asc' }, { cost: 'desc' }],
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          PricingModel: r.pricingModel,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'top_meters': {
        const records = await prisma.azureReportTopMeters.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          Meter: r.meter,
          MeterName: r.meter,
          Category: r.category,
          MeterCategory: r.category,
          Service: r.service,
          ResourceGroup: r.resourceGroup,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'by_resource_group': {
        const records = await prisma.azureReportByResourceGroup.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          ResourceGroup: r.resourceGroup,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'by_charge_type': {
        const records = await prisma.azureReportByChargeType.findMany({
          where: { reportRunId },
          orderBy: [{ month: 'asc' }, { cost: 'desc' }],
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          ChargeType: r.chargeType,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'by_region': {
        const records = await prisma.azureReportByRegion.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          ResourceLocation: r.region,
          Region: r.region,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'credit_eligibility': {
        const records = await prisma.azureReportCreditEligibility.findMany({
          where: { reportRunId },
          orderBy: [{ month: 'asc' }, { cost: 'desc' }],
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          CreditEligible: r.creditEligible,
          Cost: Number(r.cost),
        }));
        return res.json(mapped);
      }

      case 'cost_concentration_pareto': {
        const records = await prisma.azureReportCostConcentrationPareto.findMany({
          where: { reportRunId },
          orderBy: { rank: 'asc' },
        });
        const mapped = records.map((r) => ({
          Service: r.service,
          Cost: Number(r.totalCost),
          'Share %': Number(r.percentOfTotal),
          'Cumulative %': Number(r.cumulativePercent),
          Rank: r.rank,
        }));
        return res.json(mapped);
      }

      case 'anomaly_flags': {
        const records = await prisma.azureReportAnomalyFlags.findMany({
          where: { reportRunId },
          orderBy: { month: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          'Total Cost': Number(r.totalCost),
          'Rolling Avg': r.rollingAvg !== null ? Number(r.rollingAvg) : null,
          'Difference %': r.differencePercent !== null ? Number(r.differencePercent) : null,
          'Threshold %': Number(r.thresholdPercent),
          'Is Anomaly': r.isAnomaly,
        }));
        return res.json(mapped);
      }

      case 'new_services_by_month': {
        const records = await prisma.azureReportNewServicesByMonth.findMany({
          where: { reportRunId },
          orderBy: { month: 'desc' },
        });
        const mapped = records.map((r) => ({
          Month: r.month,
          Service: r.newService,
          'New Service': r.newService,
        }));
        return res.json(mapped);
      }

      case 'forecast_next_month': {
        const records = await prisma.azureReportForecastNextMonth.findMany({
          where: { reportRunId },
          orderBy: { id: 'asc' },
        });
        const mapped = records.map((r) => ({
          Method: r.method,
          'Forecasted Cost': Number(r.forecastedTotalCost),
        }));
        return res.json(mapped);
      }

      case 'volatility': {
        const records = await prisma.azureReportVolatility.findMany({
          where: { reportRunId },
          orderBy: { coefficientOfVariationPercent: 'desc' },
        });
        const mapped = records.map((r) => ({
          Service: r.service,
          'Mean Cost': Number(r.mean),
          'Std Dev': Number(r.stdDev),
          'Coeff of Variation %': Number(r.coefficientOfVariationPercent),
        }));
        return res.json(mapped);
      }

      case 'category_monthly_costs': {
        const records = await prisma.azureReportByService.findMany({
          where: { reportRunId },
          orderBy: { month: 'asc' },
        });
        const categoryMap = new Map<string, number>();
        for (const r of records) {
          const category = categorizeAzureService(r.consumedService);
          const key = `${r.month}|${category}`;
          categoryMap.set(key, (categoryMap.get(key) || 0) + Number(r.cost));
        }
        const mapped = Array.from(categoryMap.entries()).map(([key, cost]) => {
          const [month, category] = key.split('|');
          return {
            Month: month,
            Category: category,
            Cost: Math.round(cost * 100) / 100,
          };
        });
        return res.json(mapped);
      }

      case 'governance_summary': {
        const [activeSubRecords, budgets] = await Promise.all([
          prisma.azureReportBySubscription.findMany({
            where: { reportRunId },
            orderBy: { cost: 'desc' },
          }),
          prisma.azureSubscriptionBudget.findMany(),
        ]);

        const effectiveMonth = targetMonth || getLatestMonth(activeSubRecords);
        const monthSubRecords = activeSubRecords.filter(
          (s) => !effectiveMonth || s.month === effectiveMonth
        );
        const distinctMonthSubs = [
          ...new Set(
            (monthSubRecords.length > 0 ? monthSubRecords : activeSubRecords).map(
              (s) => s.subscription
            )
          ),
        ];
        const currentMonthSpend = monthSubRecords.reduce(
          (sum, s) => sum + Number(s.cost),
          0
        );

        const activeBudgets = budgets.filter((b) => isActiveBudget(b));
        const subBudgetedSubIds = new Set<string>();
        const subBudgetedKeySet = new Set<string>();
        const allBudgetedSubIds = new Set<string>();
        const rgOnlyBudgetedKeySet = new Set<string>();

        for (const b of activeBudgets) {
          allBudgetedSubIds.add(normKey(b.subscriptionId));
          if (b.scopeType !== 'RESOURCE_GROUP') {
            subBudgetedSubIds.add(normKey(b.subscriptionId));
            subBudgetedKeySet.add(normKey(b.subscriptionId));
            if (b.subscriptionName) subBudgetedKeySet.add(normKey(b.subscriptionName));
          }
        }

        for (const b of activeBudgets) {
          if (b.scopeType !== 'RESOURCE_GROUP') continue;
          const subIdKey = normKey(b.subscriptionId);
          if (subBudgetedSubIds.has(subIdKey)) continue;
          rgOnlyBudgetedKeySet.add(subIdKey);
          if (b.subscriptionName) rgOnlyBudgetedKeySet.add(normKey(b.subscriptionName));
        }

        const wrongTenantKeySet = new Set<string>();
        const permDeniedKeySet = new Set<string>();
        const notFoundKeySet = new Set<string>();
        for (const b of budgets) {
          const subIdKey = normKey(b.subscriptionId);
          if (allBudgetedSubIds.has(subIdKey)) continue;
          const keys = [subIdKey, normKey(b.subscriptionName)].filter(Boolean);
          if (b.status === 'WRONG_TENANT') {
            keys.forEach((k) => wrongTenantKeySet.add(k));
          } else if (b.status === 'PERMISSION_DENIED' || b.status === 'ERROR') {
            keys.forEach((k) => permDeniedKeySet.add(k));
          } else if (b.status === 'NOT_FOUND') {
            keys.forEach((k) => notFoundKeySet.add(k));
          }
        }

        let subBudgetedInMonth = 0;
        let rgOnlyBudgetedInMonth = 0;
        let wrongTenantInMonth = 0;
        let permDeniedOnlyInMonth = 0;
        let notFoundInMonth = 0;
        let unbudgetedInMonth = 0;

        for (const sub of distinctMonthSubs) {
          const k = normKey(sub);
          if (subBudgetedKeySet.has(k)) subBudgetedInMonth++;
          else if (rgOnlyBudgetedKeySet.has(k)) rgOnlyBudgetedInMonth++;
          else if (wrongTenantKeySet.has(k)) wrongTenantInMonth++;
          else if (permDeniedKeySet.has(k)) permDeniedOnlyInMonth++;
          else if (notFoundKeySet.has(k)) notFoundInMonth++;
          else unbudgetedInMonth++;
        }

        const totalBudgetAmount = computeSubscriptionLevelTotalBudget(activeBudgets);

        return res.json({
          rootAccount: {
            id: 'azure-root',
            name: 'Azure Subscriptions (Consolidated)',
            accountId: 'azure-root',
          },
          selectedMonth: effectiveMonth,
          totalAccounts: distinctMonthSubs.length,
          budgetedAccounts: subBudgetedInMonth,
          rgOnlyBudgetedAccounts: rgOnlyBudgetedInMonth,
          unbudgetedAccounts: unbudgetedInMonth,
          permissionDeniedAccounts: permDeniedOnlyInMonth + wrongTenantInMonth,
          wrongTenantAccounts: wrongTenantInMonth,
          notFoundAccounts: notFoundInMonth,
          totalBudgetedSpend: Math.round(totalBudgetAmount * 100) / 100,
          activeSpend: Math.round(currentMonthSpend * 100) / 100,
          currency: 'INR',
        });
      }

      case 'budgets_overview': {
        const [budgets, allSubRecords, allRgRecords, manualAzureBudgets, ownerDirectory] =
          await Promise.all([
            prisma.azureSubscriptionBudget.findMany({
              where: { status: 'BUDGETED' },
              orderBy: { amount: 'desc' },
            }),
            prisma.azureReportBySubscription.findMany({
              where: { reportRunId },
            }),
            prisma.azureReportByResourceGroup.findMany({
              where: { reportRunId },
            }),
            prisma.cloudAccountBudget
              .findMany({ where: { cloudProvider: 'azure', isActive: true } })
              .catch(() => []),
            getAzureSubscriptionOwnerDirectory({ timeoutMs: 15000 }).catch(
              () => new Map<string, AzureSubscriptionOwnerEntry>()
            ),
          ]);

        const effectiveMonth = targetMonth || getLatestMonth(allSubRecords);

        const subSpendMap = new Map<string, number>();
        for (const s of allSubRecords) {
          if (effectiveMonth && s.month !== effectiveMonth) continue;
          const k = normKey(s.subscription);
          subSpendMap.set(k, (subSpendMap.get(k) || 0) + Number(s.cost));
        }

        const rgSpendMap = new Map<string, number>();
        for (const r of allRgRecords) {
          if (effectiveMonth && r.month !== effectiveMonth) continue;
          const k = `${normKey(r.subscription)}|${normKey(r.resourceGroup)}`;
          rgSpendMap.set(k, (rgSpendMap.get(k) || 0) + Number(r.cost));
        }

        const activeBudgets = budgets
          .filter((b) => isActiveBudget(b))
          .sort((a, b) => {
            const diff = Number(b.amount || 0) - Number(a.amount || 0);
            if (diff !== 0) return diff;
            if (a.scopeType === b.scopeType) return 0;
            return a.scopeType === 'SUBSCRIPTION' ? -1 : 1;
          });

        const mapped = activeBudgets.map((b) => {
          const actualSpend = resolveBudgetSpend(b, {
            effectiveMonth,
            subSpendMap,
            rgSpendMap,
          });
          const limit = Number(b.amount || 0);
          const percentUsed = limit > 0 ? Math.round((actualSpend / limit) * 1000) / 10 : 0;
          const isRg = b.scopeType === 'RESOURCE_GROUP' && Boolean(b.resourceGroup);
          const syncMonth = b.lastSyncedAt ? new Date(b.lastSyncedAt).toISOString().slice(0, 7) : '';

          let status = 'On Track';
          if (percentUsed > 100) {
            status = 'Exceeded';
          } else if (percentUsed >= 80) {
            status = 'Warning';
          }

          const owner = resolveAzureOwnerDisplay({
            subscriptionId: b.subscriptionId,
            subscriptionName: b.subscriptionName,
            resourceGroup: isRg ? b.resourceGroup : null,
            budgetContactEmails: b.contactEmails,
            manualAzureBudgets,
            syncedAzureBudgets: activeBudgets,
            ownerDirectory,
          });

          return {
            'Linked Account': b.subscriptionName || b.subscriptionId,
            'Account ID': b.subscriptionId,
            'Budget Name': b.budgetName || 'Default Budget',
            'Scope Type': isRg ? 'RESOURCE_GROUP' : 'SUBSCRIPTION',
            Scope: isRg ? `RG: ${b.resourceGroup}` : 'Subscription',
            'Resource Group': b.resourceGroup || '',
            'Time Grain': b.timeGrain || 'Monthly',
            'Budget Limit': Math.round(limit * 100) / 100,
            'Actual Spend': Math.round(actualSpend * 100) / 100,
            'Forecast Spend':
              effectiveMonth &&
              syncMonth === effectiveMonth &&
              b.azureForecastSpend !== null &&
              b.azureForecastSpend !== undefined
                ? Math.round(Number(b.azureForecastSpend) * 100) / 100
                : null,
            '% Utilized': percentUsed,
            Status: status,
            'Permission Error': b.errorMessage || '',
            ownerName: owner.ownerName ?? null,
            ownerEmail: owner.ownerEmail ?? null,
            wbsCode: owner.wbsCode ?? null,
          };
        });

        return res.json(mapped);
      }

      case 'unbudgeted_accounts': {
        const [budgets, allSubRecords] = await Promise.all([
          prisma.azureSubscriptionBudget.findMany(),
          prisma.azureReportBySubscription.findMany({
            where: { reportRunId },
            orderBy: { cost: 'desc' },
          }),
        ]);

        const effectiveMonth = targetMonth || getLatestMonth(allSubRecords);
        const activeSubRecords = allSubRecords.filter(
          (s) => !effectiveMonth || s.month === effectiveMonth
        );

        const activeBudgets = budgets.filter((b) => isActiveBudget(b));
        const budgetedKeys = new Set<string>();
        const budgetedSubIds = new Set<string>();
        for (const b of activeBudgets) {
          if (b.subscriptionId) {
            budgetedSubIds.add(normKey(b.subscriptionId));
            budgetedKeys.add(normKey(b.subscriptionId));
          }
          if (b.subscriptionName) budgetedKeys.add(normKey(b.subscriptionName));
        }

        const issueMap = new Map<string, { status: string; errorMessage: string }>();
        const subIdByName = new Map<string, string>();
        for (const b of budgets) {
          if (b.subscriptionName && b.subscriptionId && !subIdByName.has(normKey(b.subscriptionName))) {
            subIdByName.set(normKey(b.subscriptionName), b.subscriptionId);
          }
          const subIdKey = normKey(b.subscriptionId);
          if (budgetedSubIds.has(subIdKey)) continue;

          let uiStatus = '';
          if (b.status === 'WRONG_TENANT') uiStatus = 'Wrong Tenant';
          else if (b.status === 'NOT_FOUND') uiStatus = 'Not Found';
          else if (b.status === 'PERMISSION_DENIED' || b.status === 'ERROR') uiStatus = 'Permission Denied';
          if (!uiStatus) continue;

          const entry = { status: uiStatus, errorMessage: b.errorMessage || '' };
          if (subIdKey) issueMap.set(subIdKey, entry);
          if (b.subscriptionName) issueMap.set(normKey(b.subscriptionName), entry);
        }

        const mapped = activeSubRecords
          .filter((s) => !budgetedKeys.has(normKey(s.subscription)))
          .map((s) => {
            const k = normKey(s.subscription);
            const issue = issueMap.get(k);
            return {
              'Linked Account': s.subscription,
              'Account ID': subIdByName.get(k) || s.subscription,
              Cost: Math.round(Number(s.cost) * 100) / 100,
              Status: issue ? issue.status : 'Unbudgeted',
              'Error Message':
                issue?.errorMessage || 'No active Azure budget defined for this subscription.',
            };
          });

        return res.json(mapped);
      }

      default:
        return res.status(404).json({ error: `Dataset ${cleanFilename} not found` });
    }
  } catch (err: any) {
    console.error(`Error serving Azure dataset ${req.params.filename}:`, err.message);
    res.status(500).json({ error: 'DB_QUERY_ERROR', message: err.message });
  }
});

// 9. List all Azure subscriptions / linked accounts
router.get('/linked-accounts', async (req: Request, res: Response) => {
  try {
    const targetMonth = (req.query.month && String(req.query.month).match(/^\d{4}-\d{2}$/))
      ? String(req.query.month).trim()
      : '';

    let prevMonthStr = '';
    if (targetMonth) {
      const [yearStr, monthStr] = targetMonth.split('-');
      const year = parseInt(yearStr, 10);
      const month = parseInt(monthStr, 10);
      const prevDate = new Date(Date.UTC(year, month - 2, 1));
      prevMonthStr = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    }

    let records: Array<{ month: string; subscription: string; cost: number }> = [];
    let budgets: Array<{
      subscriptionId: string;
      subscriptionName?: string | null;
      status: string;
      amount?: any;
      endDate?: Date | null;
    }> = [];

    const [latestRun, armSubs] = await Promise.all([
      getLatestAzureReportRun(),
      getAzureArmSubscriptions({ timeoutMs: 8000 }),
    ]);
    if (latestRun && prisma) {
      try {
        const subRecords = await prisma.azureReportBySubscription.findMany({
          where: { reportRunId: latestRun.id },
          orderBy: { cost: 'desc' },
        });
        records = subRecords.map((r) => ({ month: r.month, subscription: r.subscription, cost: Number(r.cost) }));
        budgets = await prisma.azureSubscriptionBudget.findMany();
      } catch (dbErr) {
        console.warn('Fallback from DB in Azure /linked-accounts:', dbErr);
      }
    }

    // Fallback if no DB records found
    const hasDbReportRecords = records.length > 0;

    if (!hasDbReportRecords) {
      const csvPath = path.resolve(__dirname, '../../../AzureUsageReports/latest/azure_usage_by_subscription.csv');
      if (fs.existsSync(csvPath)) {
        const content = fs.readFileSync(csvPath, 'utf8');
        const lines = content.trim().split('\n').slice(1);
        for (const line of lines) {
          const [m, s, c] = line.split(',');
          if (m && s && c) {
            records.push({ month: m.trim(), subscription: s.trim(), cost: parseFloat(c.trim()) || 0 });
          }
        }
      } else {
        records = [
          { month: '2026-08', subscription: 'Coforge Global IT – Migration', cost: 241255.81 },
          { month: '2026-07', subscription: 'Coforge Global IT – Migration', cost: 375826.95 },
        ];
      }
    }

    const availableMonths = [...new Set(records.map((r) => r.month))].sort();
    const effectiveMonth = targetMonth || availableMonths[availableMonths.length - 1] || '2026-08';
    if (!prevMonthStr) {
      const [yearStr, monthStr] = effectiveMonth.split('-');
      const year = parseInt(yearStr, 10);
      const month = parseInt(monthStr, 10);
      const prevDate = new Date(Date.UTC(year, month - 2, 1));
      prevMonthStr = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    }

    // Distinct subscriptions
    const subNames = [...new Set(records.map((r) => r.subscription))];
    const budgetedSubKeys = new Set<string>();
    const budgetSubIdMap = new Map<string, string>();
    for (const b of budgets) {
      if (b.subscriptionName && b.subscriptionId && !budgetSubIdMap.has(normKey(b.subscriptionName))) {
        budgetSubIdMap.set(normKey(b.subscriptionName), b.subscriptionId);
      }
      if (isActiveBudget(b)) {
        if (b.subscriptionId) {
          budgetedSubKeys.add(normKey(b.subscriptionId));
          const bareBudgetId = stripSubPrefix(b.subscriptionId);
          if (bareBudgetId) budgetedSubKeys.add(bareBudgetId);
        }
        if (b.subscriptionName) budgetedSubKeys.add(normKey(b.subscriptionName));
      }
    }

    const subTopDriverMax = new Map<string, { service: string; cost: number }>();
    const subRealIdMap = new Map<string, string>();
    if (prisma) {
      try {
        const groupedDrivers = await prisma.azureUsageRecord.groupBy({
          by: ['subscriptionId', 'subscriptionName', 'service'],
          where: {
            usageMonth: effectiveMonth,
            ...ACTIVE_USAGE_WHERE,
          },
          _sum: { effectiveCost: true },
        });

        for (const g of groupedDrivers) {
          const svcCost = Number(g._sum.effectiveCost || 0);
          const realId = g.subscriptionId && g.subscriptionId !== 'unknown' ? g.subscriptionId : '';
          const nameKey = normKey(g.subscriptionName);
          const idKey = normKey(realId);

          if (realId && nameKey && !subRealIdMap.has(nameKey)) {
            subRealIdMap.set(nameKey, realId);
          }

          for (const key of [nameKey, idKey]) {
            if (!key) continue;
            const prevBest = subTopDriverMax.get(key);
            if (!prevBest || svcCost > prevBest.cost) {
              subTopDriverMax.set(key, { service: g.service || 'Azure Services', cost: svcCost });
            }
          }
        }
      } catch (driverErr) {
        console.warn('Fallback top cost driver lookup in Azure /linked-accounts:', driverErr);
      }
    }

    // Include any registered active budgeted subscriptions not already represented in usage records
    const existingSubKeys = new Set<string>();
    for (const n of subNames) {
      const k = normKey(n);
      if (k) existingSubKeys.add(k);
      const mappedId = subRealIdMap.get(k);
      if (mappedId) existingSubKeys.add(normKey(mappedId));
    }
    for (const b of budgets) {
      if (!isActiveBudget(b)) continue;
      const nameKey = normKey(b.subscriptionName);
      const idKey = normKey(b.subscriptionId);
      if ((nameKey && existingSubKeys.has(nameKey)) || (idKey && existingSubKeys.has(idKey))) {
        continue;
      }
      const bName = b.subscriptionName || b.subscriptionId;
      if (bName) {
        subNames.push(bName);
        if (nameKey) existingSubKeys.add(nameKey);
        if (idKey) existingSubKeys.add(idKey);
      }
    }

    const armByBareId = new Map<string, ArmSubscriptionSummary>();
    const armNameCounts = new Map<string, number>();
    for (const arm of armSubs) {
      armByBareId.set(arm.subscriptionId, arm);
      const nk = normKey(arm.name);
      if (nk) armNameCounts.set(nk, (armNameCounts.get(nk) || 0) + 1);
    }
    const armByUniqueName = new Map<string, ArmSubscriptionSummary>();
    for (const arm of armSubs) {
      const nk = normKey(arm.name);
      if (nk && armNameCounts.get(nk) === 1) {
        armByUniqueName.set(nk, arm);
      }
    }
    const billedSubNameSet = new Set(records.map((r) => normKey(r.subscription)));

    const rawAccounts = subNames.map((name, idx) => {
      const currRec = records.find((r) => r.subscription === name && r.month === effectiveMonth);
      const prevRec = records.find((r) => r.subscription === name && r.month === prevMonthStr);
      const currentSpend = currRec ? currRec.cost : 0;
      const previousSpend = prevRec ? prevRec.cost : 0;
      const diff = currentSpend - previousSpend;
      const momChangePercent = previousSpend > 0 ? Number(((diff / previousSpend) * 100).toFixed(1)) : 0;

      const key = normKey(name);
      const armFromUniqueName = armByUniqueName.get(key);
      const subId =
        subRealIdMap.get(key) ||
        budgetSubIdMap.get(key) ||
        (armFromUniqueName ? `/subscriptions/${armFromUniqueName.subscriptionId}` : (name.startsWith('/subscriptions/') ? name : `sub-${idx + 1}`));
      const bareSubId = stripSubPrefix(subId);
      const hasBudget =
        budgetedSubKeys.has(key) ||
        budgetedSubKeys.has(normKey(subId)) ||
        (Boolean(bareSubId) && budgetedSubKeys.has(bareSubId));
      const budgetStatus: 'Budgeted' | 'Unbudgeted' = hasBudget ? 'Budgeted' : 'Unbudgeted';
      const hasRealGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bareSubId);
      const matchedArm = armByBareId.get(bareSubId) || (!hasRealGuid ? armFromUniqueName : undefined);
      const armDisplayName = matchedArm && normKey(matchedArm.name) !== key ? matchedArm.name : null;
      const status = matchedArm ? mapArmStateToStatus(matchedArm.state) : 'ACTIVE';
      const hasBillingData = billedSubNameSet.has(key);
      const topCostDriver =
        subTopDriverMax.get(key)?.service ||
        subTopDriverMax.get(normKey(subId))?.service ||
        (currentSpend > 0 ? 'Azure Services' : 'None recorded');

      return {
        linkedAccountId: subId,
        accountName: name,
        armDisplayName,
        status,
        selectedMonth: effectiveMonth,
        currentSpend: Number(currentSpend.toFixed(2)),
        previousSpend: Number(previousSpend.toFixed(2)),
        momChangePercent,
        hasBudget,
        budgetStatus,
        topCostDriver,
        hasBillingData,
      };
    });

    // Merge split rows that belong to the same real /subscriptions/<guid> (e.g. null SubAccountName in one month vs named in another)
    const mergedById = new Map<string, typeof rawAccounts[number]>();
    for (const acc of rawAccounts) {
      const mergeKey = acc.linkedAccountId.startsWith('/subscriptions/')
        ? normKey(acc.linkedAccountId)
        : `name:${normKey(acc.accountName)}`;
      const existing = mergedById.get(mergeKey);
      if (!existing) {
        mergedById.set(mergeKey, acc);
      } else {
        existing.currentSpend = Number((existing.currentSpend + acc.currentSpend).toFixed(2));
        existing.previousSpend = Number((existing.previousSpend + acc.previousSpend).toFixed(2));
        const diff = existing.currentSpend - existing.previousSpend;
        existing.momChangePercent =
          existing.previousSpend > 0 ? Number(((diff / existing.previousSpend) * 100).toFixed(1)) : 0;
        if (existing.accountName.startsWith('/subscriptions/') && !acc.accountName.startsWith('/subscriptions/')) {
          existing.accountName = acc.accountName;
        }
        if (!existing.armDisplayName && acc.armDisplayName) {
          existing.armDisplayName = acc.armDisplayName;
        }
        if (acc.status === 'SUSPENDED') {
          existing.status = 'SUSPENDED';
        }
        if (acc.hasBillingData) {
          existing.hasBillingData = true;
        }
        if (acc.hasBudget) {
          existing.hasBudget = true;
          existing.budgetStatus = 'Budgeted';
        }
        if (existing.topCostDriver === 'None recorded' && acc.topCostDriver !== 'None recorded') {
          existing.topCostDriver = acc.topCostDriver;
        }
      }
    }

    // Integrate ARM-only subscriptions from Azure Resource Graph so Admin search covers DB + API
    const seenBareIds = new Set<string>();
    const seenSyntheticNames = new Set<string>();
    for (const acc of mergedById.values()) {
      const bare = stripSubPrefix(acc.linkedAccountId);
      if (bare && !/^sub-\d+$/i.test(bare)) {
        seenBareIds.add(bare);
      } else if (acc.accountName) {
        seenSyntheticNames.add(normKey(acc.accountName));
      }
    }
    for (const arm of armSubs) {
      const armNameKey = normKey(arm.name);
      if (seenBareIds.has(arm.subscriptionId)) {
        continue;
      }
      if (armNameKey && seenSyntheticNames.has(armNameKey)) {
        seenSyntheticNames.delete(armNameKey);
        continue;
      }
      const prefixedId = `/subscriptions/${arm.subscriptionId}`;
      const hasBudget =
        budgetedSubKeys.has(arm.subscriptionId) ||
        budgetedSubKeys.has(normKey(prefixedId)) ||
        Boolean(armNameKey && armByUniqueName.has(armNameKey) && budgetedSubKeys.has(armNameKey));
      mergedById.set(normKey(prefixedId), {
        linkedAccountId: prefixedId,
        accountName: arm.name,
        armDisplayName: null,
        status: mapArmStateToStatus(arm.state),
        selectedMonth: effectiveMonth,
        currentSpend: 0,
        previousSpend: 0,
        momChangePercent: 0,
        hasBudget,
        budgetStatus: hasBudget ? 'Budgeted' : 'Unbudgeted',
        topCostDriver: 'None recorded',
        hasBillingData: false,
      });
      seenBareIds.add(arm.subscriptionId);
    }

    const accounts = Array.from(mergedById.values());
    accounts.sort(
      (a, b) =>
        b.currentSpend - a.currentSpend ||
        Number(b.hasBillingData) - Number(a.hasBillingData) ||
        a.accountName.localeCompare(b.accountName)
    );

    const activeAccountsCount = accounts.filter((a) => a.status === 'ACTIVE').length;
    const suspendedAccountsCount = accounts.length - activeAccountsCount;
    const billedAccountsCount = accounts.filter((a) => a.hasBillingData).length;
    const armOnlyAccountsCount = accounts.length - billedAccountsCount;
    const budgetedBilledCount = accounts.filter((a) => a.hasBillingData && a.hasBudget).length;
    const unbudgetedBilledCount = billedAccountsCount - budgetedBilledCount;

    return res.json({
      rootAccount: {
        id: 'azure-root',
        name: 'Coforge Limited',
        azureBillingAccountId: '46422962',
      },
      selectedMonth: effectiveMonth,
      totalLinkedAccounts: accounts.length,
      activeAccountsCount,
      suspendedAccountsCount,
      billedAccountsCount,
      armOnlyAccountsCount,
      budgetedCount: accounts.filter((a) => a.hasBudget).length,
      unbudgetedCount: accounts.filter((a) => !a.hasBudget).length,
      budgetedBilledCount,
      unbudgetedBilledCount,
      totalSpend: Number(accounts.reduce((sum, a) => sum + a.currentSpend, 0).toFixed(2)),
      accounts,
    });
  } catch (err: any) {
    console.error('Error in Azure /linked-accounts:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// 10. Get 360-degree deep dive details for a single Azure subscription
router.get('/linked-accounts/:linkedAccountId', async (req: Request, res: Response) => {
  try {
    const { linkedAccountId } = req.params;
    const targetMonth = (req.query.month && String(req.query.month).match(/^\d{4}-\d{2}$/))
      ? String(req.query.month).trim()
      : '';
    const queryName = req.query.name ? String(req.query.name).trim() : '';

    let records: Array<{ month: string; subscription: string; cost: number }> = [];
    let budgets: Array<{
      subscriptionId: string;
      subscriptionName?: string | null;
      status: string;
      amount?: any;
      endDate?: Date | null;
    }> = [];
    const [latestRun, detailArmSubs] = await Promise.all([
      getLatestAzureReportRun(),
      getAzureArmSubscriptions({ timeoutMs: 8000 }),
    ]);
    if (latestRun && prisma) {
      try {
        const subRecords = await prisma.azureReportBySubscription.findMany({
          where: { reportRunId: latestRun.id },
          orderBy: { month: 'asc' },
        });
        records = subRecords.map((r) => ({ month: r.month, subscription: r.subscription, cost: Number(r.cost) }));
        budgets = await prisma.azureSubscriptionBudget.findMany();
      } catch (dbErr) {
        console.warn('Fallback from DB in detail route:', dbErr);
      }
    }

    const hasDbReportRecords = records.length > 0;

    if (!hasDbReportRecords) {
      const csvPath = path.resolve(__dirname, '../../../AzureUsageReports/latest/azure_usage_by_subscription.csv');
      if (fs.existsSync(csvPath)) {
        const content = fs.readFileSync(csvPath, 'utf8');
        const lines = content.trim().split('\n').slice(1);
        for (const line of lines) {
          const [m, s, c] = line.split(',');
          if (m && s && c) {
            records.push({ month: m.trim(), subscription: s.trim(), cost: parseFloat(c.trim()) || 0 });
          }
        }
      }
    }

    const availableMonths = [...new Set(records.map((r) => r.month))].sort();
    const effectiveMonth = targetMonth || availableMonths[availableMonths.length - 1] || '2026-08';

    let prevMonthStr = '';
    const [yearStr, monthStr] = effectiveMonth.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    const prevDate = new Date(Date.UTC(year, month - 2, 1));
    prevMonthStr = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;

    // Distinct subscription names available
    const subNames = [...new Set(records.map((r) => r.subscription))];

    // Multi-tier Subscription Resolution: ID, Name, or synthetic slug (sub-1, sub-2)
    let resolvedName = queryName;
    let resolvedId = linkedAccountId;

    // 1. Match from budgets list (prefer active BUDGETED row if multiple exist)
    const bareParamId = linkedAccountId.replace(/^\/?subscriptions\//i, '').toLowerCase();
    const matchesBudgetSub = (b: typeof budgets[number]) =>
      b.subscriptionId.toLowerCase() === linkedAccountId.toLowerCase() ||
      b.subscriptionId.replace(/^\/?subscriptions\//i, '').toLowerCase() === bareParamId ||
      b.subscriptionName?.toLowerCase() === linkedAccountId.toLowerCase() ||
      (queryName && b.subscriptionName?.toLowerCase() === queryName.toLowerCase());
    const matchedBudget =
      budgets.find((b) => isActiveBudget(b) && matchesBudgetSub(b)) ||
      budgets.find(matchesBudgetSub);
    if (matchedBudget) {
      if (!resolvedName && matchedBudget.subscriptionName) resolvedName = matchedBudget.subscriptionName;
      if (matchedBudget.subscriptionId) resolvedId = matchedBudget.subscriptionId;
    }

    // 2. Match synthetic index slug (sub-1, sub-2)
    const slugMatch = linkedAccountId.match(/^sub-(\d+)$/i);
    if (slugMatch) {
      const subIndex = parseInt(slugMatch[1], 10) - 1;
      if (subNames[subIndex]) {
        resolvedName = resolvedName || subNames[subIndex];
      }
    }

    // 3. Match from records
    const subRecord = records.find((r) =>
      r.subscription.toLowerCase() === linkedAccountId.toLowerCase() ||
      r.subscription.replace(/^\/?subscriptions\//i, '').toLowerCase() === bareParamId ||
      (resolvedName && r.subscription.toLowerCase() === resolvedName.toLowerCase())
    );
    let reportSubscriptionName = '';
    if (subRecord) {
      resolvedName = subRecord.subscription;
      reportSubscriptionName = subRecord.subscription;
    } else if (matchedBudget?.subscriptionName) {
      const budgetRec = records.find(
        (r) => r.subscription.toLowerCase() === matchedBudget.subscriptionName!.toLowerCase()
      );
      if (budgetRec) {
        reportSubscriptionName = budgetRec.subscription;
      }
    }

    // 4. Resolve canonical FOCUS subscription name when ARM name differs from FOCUS SubAccountName (e.g. renamed sub)
    if (!reportSubscriptionName && prisma && !slugMatch) {
      try {
        const usageMatch = await prisma.azureUsageRecord.findFirst({
          where: buildAzureSubscriptionUsageWhere(resolvedId || linkedAccountId, resolvedName),
          select: { subscriptionName: true, subscriptionId: true },
        });
        if (usageMatch) {
          if (usageMatch.subscriptionId && usageMatch.subscriptionId !== 'unknown' && resolvedId === linkedAccountId) {
            resolvedId = usageMatch.subscriptionId;
          }
          if (usageMatch.subscriptionName) {
            if (!resolvedName) resolvedName = usageMatch.subscriptionName;
            const rec = records.find(
              (r) => r.subscription.toLowerCase() === usageMatch.subscriptionName!.toLowerCase()
            );
            if (rec) reportSubscriptionName = rec.subscription;
          }
        }
      } catch {
        // ignore lookup failure
      }
    }

    // 5. Fallback to ARM metadata for name/state if not yet resolved (e.g., direct GUID URL with no ?name=)
    const bareParamIdCheck = stripSubPrefix(linkedAccountId);
    const bareTargetId = stripSubPrefix(resolvedId || linkedAccountId);
    const isGuidParam = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bareParamIdCheck);
    const matchedArmDetail =
      detailArmSubs.find((a) => a.subscriptionId === bareTargetId || a.subscriptionId === bareParamIdCheck) ||
      (!isGuidParam && resolvedName
        ? (() => {
            const matches = detailArmSubs.filter((a) => normKey(a.name) === normKey(resolvedName));
            return matches.length === 1 ? matches[0] : undefined;
          })()
        : undefined);
    if (!resolvedName && matchedArmDetail?.name) {
      resolvedName = matchedArmDetail.name;
    }

    // Final resolution: never force a hardcoded default migration subscription
    const accountName = resolvedName || reportSubscriptionName || decodeURIComponent(linkedAccountId);
    const cleanSubId = resolvedId || linkedAccountId;
    const effectiveReportName = reportSubscriptionName || accountName;
    const accountStatus = matchedArmDetail ? mapArmStateToStatus(matchedArmDetail.state) : 'ACTIVE';

    // Historical spend strictly filtered by resolved subscription
    const historicalMonthlySpend = records
      .filter((r) => r.subscription.toLowerCase() === effectiveReportName.toLowerCase())
      .slice(-6)
      .map((r) => ({
        month: r.month,
        cost: Number(r.cost.toFixed(2)),
      }));

    const currRec = records.find((r) => r.subscription.toLowerCase() === effectiveReportName.toLowerCase() && r.month === effectiveMonth);
    const prevRec = records.find((r) => r.subscription.toLowerCase() === effectiveReportName.toLowerCase() && r.month === prevMonthStr);
    const currentSpend = currRec ? currRec.cost : 0;
    const previousSpend = prevRec ? prevRec.cost : 0;
    const diff = currentSpend - previousSpend;
    const momChangePercent = previousSpend > 0 ? Number(((diff / previousSpend) * 100).toFixed(1)) : 0;

    // Variance calculation
    const costs = historicalMonthlySpend.map((h) => h.cost);
    const mean = costs.length > 0 ? costs.reduce((a, b) => a + b, 0) / costs.length : currentSpend;
    const variance = costs.length > 0 ? costs.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / costs.length : 0;
    const stdDev = Math.sqrt(variance);

    // Multi-tier Resolution for Live Azure Services and Regions
    let services: Array<{
      service: string;
      cost: number;
      previousCost?: number;
      momChangePercent?: number;
      sharePct: number;
    }> = [];
    let regions: Array<{ region: string; cost: number; sharePct: number }> = [];
    let resourceGroups: Array<{ resourceGroup: string; cost: number; sharePct: number }> = [];

    // Tier 1: Query SQL database (Prisma)
    let hasAnyUsageInDb = false;
    if (prisma) {
      try {
        const subFilter = buildAzureSubscriptionUsageWhere(cleanSubId, effectiveReportName);

        // 1a & 1b. Current services, previous-month services, and regions from azureUsageRecord
        const [dbServices, dbPrevServices, dbRegions] = await Promise.all([
          prisma.azureUsageRecord.groupBy({
            by: ['service'],
            where: {
              usageMonth: effectiveMonth,
              ...subFilter,
            },
            _sum: { effectiveCost: true },
          }),
          prisma.azureUsageRecord.groupBy({
            by: ['service'],
            where: {
              usageMonth: prevMonthStr,
              ...subFilter,
            },
            _sum: { effectiveCost: true },
          }),
          prisma.azureUsageRecord.groupBy({
            by: ['region'],
            where: {
              usageMonth: effectiveMonth,
              ...subFilter,
            },
            _sum: { effectiveCost: true },
          }),
        ]);

        const prevServiceCostMap = new Map<string, number>();
        for (const ps of dbPrevServices) {
          prevServiceCostMap.set(
            ps.service || 'Azure Services',
            Number(Number(ps._sum.effectiveCost || 0).toFixed(2))
          );
        }

        if (dbServices.length > 0) {
          const totalSvc = dbServices.reduce((sum, s) => sum + Number(s._sum.effectiveCost || 0), 0) || 1;
          services = dbServices
            .map((s) => {
              const serviceName = s.service || 'Azure Services';
              const cost = Number(Number(s._sum.effectiveCost || 0).toFixed(2));
              const previousCost = prevServiceCostMap.get(serviceName) ?? 0;
              const svcMom =
                previousCost > 0
                  ? Number((((cost - previousCost) / previousCost) * 100).toFixed(1))
                  : 0;
              return {
                service: serviceName,
                cost,
                previousCost,
                momChangePercent: svcMom,
                sharePct: Math.round((cost / totalSvc) * 100),
              };
            })
            .filter((s) => s.cost > 0)
            .sort((a, b) => b.cost - a.cost);
        }

        if (dbRegions.length > 0) {
          const totalRgn = dbRegions.reduce((sum, r) => sum + Number(r._sum.effectiveCost || 0), 0) || 1;
          regions = dbRegions
            .map((r) => {
              const cost = Number(Number(r._sum.effectiveCost || 0).toFixed(2));
              return {
                region: r.region || 'global',
                cost,
                sharePct: Math.round((cost / totalRgn) * 100),
              };
            })
            .filter((r) => r.cost > 0)
            .sort((a, b) => b.cost - a.cost);
        }

        // 1c. Resource Groups from pre-aggregated azureReportByResourceGroup
        if (latestRun) {
          const dbRGs = await prisma.azureReportByResourceGroup.findMany({
            where: {
              reportRunId: latestRun.id,
              month: effectiveMonth,
              subscription: effectiveReportName,
            },
            orderBy: { cost: 'desc' },
          });

          if (dbRGs.length > 0) {
            const totalRg = dbRGs.reduce((sum, rg) => sum + Number(rg.cost || 0), 0) || 1;
            resourceGroups = dbRGs
              .map((rg) => {
                const cost = Number(Number(rg.cost || 0).toFixed(2));
                return {
                  resourceGroup: rg.resourceGroup,
                  cost,
                  sharePct: Math.round((cost / totalRg) * 100),
                };
              })
              .filter((rg) => rg.cost > 0);
          }
        }

        if (
          historicalMonthlySpend.length === 0 &&
          services.length === 0 &&
          regions.length === 0 &&
          resourceGroups.length === 0
        ) {
          const anyUsageRow = await prisma.azureUsageRecord.findFirst({
            where: subFilter,
            select: { id: true },
          });
          hasAnyUsageInDb = Boolean(anyUsageRow);
        }
      } catch (dbErr) {
        console.warn('DB query fallback for services/regions:', dbErr);
      }
    }

    // Tier 2: Try reading detailed services/regions from usage-details.json only when DB reports are unavailable
    if (!hasDbReportRecords && services.length === 0 && regions.length === 0) {
      try {
        const usagePath = path.resolve(__dirname, '../../../data/azure/usage-details.json');
        if (fs.existsSync(usagePath)) {
          const rawJson = fs.readFileSync(usagePath, 'utf8');
          const usageData = JSON.parse(rawJson);
          const normAccountName = accountName.replace(/[\u2010-\u2015]/g, '-').toLowerCase().trim();
          const normCleanId = cleanSubId.replace(/[\u2010-\u2015]/g, '-').toLowerCase().trim();

          const monthUsage = usageData.filter((u: any) => {
            const isMonth = (u.date || u.billingPeriodStartDate || '').startsWith(effectiveMonth);
            const uSubId = (u.subscriptionId || u.SubscriptionId || '').toLowerCase().trim();
            const uSubName = (u.subscriptionName || u.SubscriptionName || '').replace(/[\u2010-\u2015]/g, '-').toLowerCase().trim();
            const subMatch = (
              (uSubId && (uSubId === normCleanId || uSubId === normAccountName)) ||
              (uSubName && (uSubName === normAccountName || uSubName === normCleanId))
            );
            return isMonth && subMatch;
          });

          if (monthUsage.length > 0) {
            const svcMap = new Map<string, number>();
            const rgnMap = new Map<string, number>();
            for (const item of monthUsage) {
              const sName = item.consumedService || 'Azure Services';
              const rName = item.resourceLocation || 'global';
              const cost = Number(item.cost || 0);
              svcMap.set(sName, (svcMap.get(sName) || 0) + cost);
              rgnMap.set(rName, (rgnMap.get(rName) || 0) + cost);
            }
            const totalSvc = Array.from(svcMap.values()).reduce((a, b) => a + b, 0) || 1;
            services = Array.from(svcMap.entries())
              .map(([service, cost]) => ({
                service,
                cost: Number(cost.toFixed(2)),
                sharePct: Math.round((cost / totalSvc) * 100),
              }))
              .filter((s) => s.cost > 0)
              .sort((a, b) => b.cost - a.cost);

            const totalRgn = Array.from(rgnMap.values()).reduce((a, b) => a + b, 0) || 1;
            regions = Array.from(rgnMap.entries())
              .map(([region, cost]) => ({
                region,
                cost: Number(cost.toFixed(2)),
                sharePct: Math.round((cost / totalRgn) * 100),
              }))
              .filter((r) => r.cost > 0)
              .sort((a, b) => b.cost - a.cost);
          }
        }
      } catch (e) {
        // Fallback to CSV
      }
    }

    // Tier 3: CSV fallback reports only when DB reports are unavailable
    if (!hasDbReportRecords && regions.length === 0 && (subNames.length <= 1 || accountName.toLowerCase().includes('migration'))) {
      const rgnCsvPath = path.resolve(__dirname, '../../../AzureUsageReports/latest/azure_usage_by_region.csv');
      if (fs.existsSync(rgnCsvPath)) {
        const content = fs.readFileSync(rgnCsvPath, 'utf8');
        const lines = content.trim().split('\n').slice(1);
        const rgnMap = new Map<string, number>();
        for (const line of lines) {
          const [m, r, c] = line.split(',');
          if (m && r && c && m.trim() === effectiveMonth) {
            const cost = parseFloat(c.trim()) || 0;
            if (cost > 0) {
              rgnMap.set(r.trim(), cost);
            }
          }
        }
        if (rgnMap.size > 0) {
          const totalRgn = Array.from(rgnMap.values()).reduce((a, b) => a + b, 0) || 1;
          regions = Array.from(rgnMap.entries())
            .map(([region, cost]) => ({
              region,
              cost: Number(cost.toFixed(2)),
              sharePct: Math.round((cost / totalRgn) * 100),
            }))
            .sort((a, b) => b.cost - a.cost);
        }
      }
    }

    if (!hasDbReportRecords && services.length === 0 && (subNames.length <= 1 || accountName.toLowerCase().includes('migration'))) {
      const svcCsvPath = path.resolve(__dirname, '../../../AzureUsageReports/latest/azure_usage_by_service.csv');
      if (fs.existsSync(svcCsvPath)) {
        const content = fs.readFileSync(svcCsvPath, 'utf8');
        const lines = content.trim().split('\n').slice(1);
        const svcMap = new Map<string, number>();
        for (const line of lines) {
          const [m, s, c] = line.split(',');
          if (m && s && c && m.trim() === effectiveMonth) {
            const cost = parseFloat(c.trim()) || 0;
            if (cost > 0) {
              svcMap.set(s.trim(), cost);
            }
          }
        }
        if (svcMap.size > 0) {
          const totalSvc = Array.from(svcMap.values()).reduce((a, b) => a + b, 0) || 1;
          services = Array.from(svcMap.entries())
            .map(([service, cost]) => ({
              service,
              cost: Number(cost.toFixed(2)),
              sharePct: Math.round((cost / totalSvc) * 100),
            }))
            .sort((a, b) => b.cost - a.cost);
        }
      }
    }

    const hasDbData =
      historicalMonthlySpend.length > 0 ||
      services.length > 0 ||
      regions.length > 0 ||
      resourceGroups.length > 0 ||
      hasAnyUsageInDb;
    const hasSelectedMonthData =
      Boolean(currRec) ||
      services.length > 0 ||
      regions.length > 0 ||
      resourceGroups.length > 0;
    const availabilityReason: 'ok' | 'no_data_for_selected_month' | 'not_in_db' = !hasDbData
      ? 'not_in_db'
      : !hasSelectedMonthData
      ? 'no_data_for_selected_month'
      : 'ok';
    const availabilityMessage =
      availabilityReason === 'not_in_db'
        ? 'No cost data for this subscription exists in the database.'
        : availabilityReason === 'no_data_for_selected_month'
        ? `No billing records are recorded yet in the database for ${effectiveMonth}. Historical billing data from prior months is shown below.`
        : null;

    const hasBudget = matchedBudget ? matchedBudget.status === 'BUDGETED' : false;
    const budgetStatus: 'Budgeted' | 'Unbudgeted' = hasBudget ? 'Budgeted' : 'Unbudgeted';
    const topCostDriver = !hasDbData
      ? 'None'
      : services[0]?.service || (currentSpend > 0 ? 'Cloud Infrastructure' : 'None recorded');

    return res.json({
      account: {
        linkedAccountId: cleanSubId,
        accountName,
        status: accountStatus,
        rootAccount: {
          id: 'azure-root',
          name: 'Coforge Limited',
          azureBillingAccountId: '46422962',
        },
      },
      selectedMonth: effectiveMonth,
      dataAvailability: {
        hasDbData,
        hasSelectedMonthData,
        reason: availabilityReason,
        message: availabilityMessage,
      },
      financials: hasDbData
        ? {
            currentMonth: effectiveMonth,
            currentSpend: Number(currentSpend.toFixed(2)),
            previousSpend: Number(previousSpend.toFixed(2)),
            momChangePercent,
            historicalMonthlySpend,
          }
        : {
            currentMonth: effectiveMonth,
            currentSpend: 0,
            previousSpend: 0,
            momChangePercent: 0,
            historicalMonthlySpend: [],
          },
      variance: hasDbData
        ? {
            mean: Number(mean.toFixed(2)),
            stdDev: Number(stdDev.toFixed(2)),
            min: costs.length > 0 ? Math.min(...costs) : currentSpend,
            max: costs.length > 0 ? Math.max(...costs) : currentSpend,
            latestVsMeanPct: mean > 0 ? Number((((currentSpend - mean) / mean) * 100).toFixed(1)) : 0,
            volatilityCategory: stdDev / (mean || 1) > 0.5 ? 'Volatile' : 'Moderate',
          }
        : {
            mean: 0,
            stdDev: 0,
            min: 0,
            max: 0,
            latestVsMeanPct: 0,
            volatilityCategory: 'None',
          },
      governance: {
        hasBudget,
        status: budgetStatus,
        topCostDriver,
      },
      liveAzure: hasDbData
        ? {
            available: services.length > 0 || regions.length > 0,
            services,
            regions,
            resourceGroups,
          }
        : {
            available: false,
            services: [],
            regions: [],
            resourceGroups: [],
          },
    });
  } catch (err: any) {
    console.error('Error in Azure /linked-accounts/:linkedAccountId:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

export default router;
