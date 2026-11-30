import { Router, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../db.ts';
import { ensureAlertTablesExist } from '../db-alert-tables.ts';
import { categorizeAzureService } from './azure-categories.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = Router();
let isBudgetSyncRunning = false;

const ACTIVE_USAGE_WHERE = {
  isDuplicateOfEarlierRow: false,
  isSupersededByLaterRow: false,
  OR: [{ ingestionRunId: null }, { ingestionRun: { status: 'success' } }],
};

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
  b: { status: string; endDate?: Date | null; amount?: any },
  now = new Date()
): boolean {
  return (
    b.status === 'BUDGETED' &&
    Number(b.amount || 0) > 0 &&
    (!b.endDate || new Date(b.endDate) >= now)
  );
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

// 2. Alert evaluation dates
router.get('/alerts/dates', async (req: Request, res: Response) => {
  try {
    if (prisma) {
      await ensureAlertTablesExist(prisma);
      const dateRecords = await prisma.azureCostAlert.findMany({
        select: { evaluationDate: true },
        distinct: ['evaluationDate'],
        orderBy: { evaluationDate: 'desc' },
      });
      const dates: string[] = dateRecords.map((d: any) => d.evaluationDate);

      // Check logs directory for precomputed files as supplementary dates
      const logsDir = path.resolve(__dirname, '../../alerts/logs');
      if (fs.existsSync(logsDir)) {
        const files = fs.readdirSync(logsDir);
        for (const f of files) {
          const match = f.match(/alert-(?:report|preview)-(\d{4}-\d{2}-\d{2})\.(?:json|html)/);
          if (match && !dates.includes(match[1])) {
            dates.push(match[1]);
          }
        }
      }
      return res.json(dates.sort().reverse());
    }
    res.json([]);
  } catch (err: any) {
    console.error('Error fetching alert dates:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 3. Alerts for a specific evaluation date
router.get('/alerts', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }
    await ensureAlertTablesExist(prisma);
    let date = req.query.date as string | undefined;

    if (!date) {
      const latestAlert = await prisma.azureCostAlert.findFirst({
        orderBy: { evaluationDate: 'desc' },
        select: { evaluationDate: true },
      });
      date = latestAlert?.evaluationDate;
    }

    if (!date) {
      const logsDir = path.resolve(__dirname, '../../alerts/logs');
      if (fs.existsSync(logsDir)) {
        const files = fs.readdirSync(logsDir).filter(f => f.startsWith('alert-report-') && f.endsWith('.json'));
        if (files.length > 0) {
          files.sort().reverse();
          const match = files[0].match(/alert-report-(\d{4}-\d{2}-\d{2})\.json/);
          if (match) date = match[1];
        }
      }
    }

    if (!date) {
      return res.json({
        evaluationDate: '',
        summary: { total: 0, critical: 0, high: 0, warning: 0, info: 0 },
        alerts: [],
      });
    }

    const dbAlerts = await prisma.azureCostAlert.findMany({
      where: { evaluationDate: date },
      orderBy: [{ severity: 'desc' }, { absoluteIncrease: 'desc' }],
    });

    if (dbAlerts && dbAlerts.length > 0) {
      const formattedAlerts = dbAlerts.map((a: any) => ({
        id: a.id,
        alertType: a.alertType,
        severity: a.severity,
        evaluationDate: a.evaluationDate,
        billingCurrency: a.billingCurrency,
        currentCost: Number(a.currentCost),
        baselineCost: a.baselineCost !== null ? Number(a.baselineCost) : undefined,
        absoluteIncrease: Number(a.absoluteIncrease),
        percentIncrease: a.percentIncrease !== null ? Number(a.percentIncrease) : undefined,
        subscriptionId: a.subscriptionId,
        subscriptionName: a.subscriptionName,
        resourceId: a.resourceId,
        resourceName: a.resourceName,
        resourceGroup: a.resourceGroup,
        service: a.service,
        firstSeenDate: a.firstSeenDate,
        currentQuantity: a.currentQuantity !== null ? Number(a.currentQuantity) : undefined,
        baselineQuantity: a.baselineQuantity !== null ? Number(a.baselineQuantity) : undefined,
        meterId: a.meterId,
        meterName: a.meterName,
        meterCategory: a.meterCategory,
        meterSubCategory: a.meterSubCategory,
        unitOfMeasure: a.unitOfMeasure,
        likelyDrivenBy: a.driverAnnotationJson ? JSON.parse(a.driverAnnotationJson) : undefined,
      }));

      const summary = {
        total: formattedAlerts.length,
        critical: formattedAlerts.filter((a: any) => a.severity === 'CRITICAL').length,
        high: formattedAlerts.filter((a: any) => a.severity === 'HIGH').length,
        warning: formattedAlerts.filter((a: any) => a.severity === 'WARNING').length,
        info: formattedAlerts.filter((a: any) => a.severity === 'INFO').length,
        subscriptionCostSpikes: formattedAlerts.filter((a: any) => a.alertType === 'SUBSCRIPTION_COST_SPIKE').length,
        serviceCostSpikes: formattedAlerts.filter((a: any) => a.alertType === 'SERVICE_COST_SPIKE').length,
        resourceCostSpikes: formattedAlerts.filter((a: any) => a.alertType === 'RESOURCE_COST_SPIKE').length,
        newExpensiveResources: formattedAlerts.filter((a: any) => a.alertType === 'NEW_EXPENSIVE_RESOURCE').length,
        quantitySpikes: formattedAlerts.filter((a: any) => a.alertType === 'QUANTITY_SPIKE').length,
      };

      return res.json({
        evaluationDate: date,
        summary,
        alerts: formattedAlerts,
      });
    }

    // Fallback to JSON report in logs if exists
    const reportPath = path.resolve(__dirname, `../../alerts/logs/alert-report-${date}.json`);
    if (fs.existsSync(reportPath)) {
      const data = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      return res.json(data);
    }

    res.json({
      evaluationDate: date,
      summary: { total: 0, critical: 0, high: 0, warning: 0, info: 0 },
      alerts: [],
    });
  } catch (err: any) {
    console.error('Error fetching alerts:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 4. Meters catalogue for selection
router.get('/meters', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }
    const latestRun = await getLatestAzureReportRun();
    let meters: Array<{ meter: string; category: string; service: string }> = [];

    if (latestRun) {
      const topMeters = await prisma.azureReportTopMeters.findMany({
        where: { reportRunId: latestRun.id },
        distinct: ['meter'],
        select: { meter: true, category: true, service: true },
        orderBy: { cost: 'desc' },
      });
      meters = topMeters;
    }

    if (meters.length === 0) {
      const fromUsage = await prisma.azureUsageRecord.findMany({
        distinct: ['meterName'],
        select: { meterName: true, meterCategory: true, service: true },
        take: 100,
      });
      meters = fromUsage.map((m: any) => ({
        meter: m.meterName || '',
        category: m.meterCategory || '',
        service: m.service || '',
      })).filter((m: any) => Boolean(m.meter));
    }

    res.json(meters);
  } catch (err: any) {
    console.error('Error fetching meters:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 5. Meter budgets list with current month usage & status
router.get('/meter-budgets', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }
    await ensureAlertTablesExist(prisma);
    const budgets = await prisma.azureMeterBudget.findMany({
      orderBy: { createdAt: 'desc' },
    });

    // Detect latest month with data
    const [latestRecord, latestRun] = await Promise.all([
      prisma.azureUsageRecord.findFirst({
        where: ACTIVE_USAGE_WHERE,
        orderBy: { usageDate: 'desc' },
        select: { usageDate: true, usageMonth: true },
      }),
      getLatestAzureReportRun(),
    ]);
    const currentMonth = latestRecord
      ? (latestRecord.usageMonth || latestRecord.usageDate.toISOString().slice(0, 7))
      : new Date().toISOString().slice(0, 7);

    const enriched = await Promise.all(
      budgets.map(async (b: any) => {
        let currentSpend = 0;
        try {
          const sumResult = await prisma.azureUsageRecord.aggregate({
            where: {
              ...ACTIVE_USAGE_WHERE,
              meterName: b.meterName,
              usageMonth: currentMonth,
            },
            _sum: { effectiveCost: true },
          });
          currentSpend = Number(sumResult._sum.effectiveCost || 0);

          if (currentSpend === 0 && latestRun) {
            const reportMeter = await prisma.azureReportTopMeters.findFirst({
              where: { reportRunId: latestRun.id, meter: b.meterName, month: currentMonth },
            });
            if (reportMeter) {
              currentSpend = Number(reportMeter.cost);
            }
          }
        } catch {
          // fallback gracefully
        }

        const limit = Number(b.monthlyBudget) || 1;
        const percentUsed = (currentSpend / limit) * 100;
        let status = 'NORMAL';
        if (percentUsed >= 100) status = percentUsed > 100 ? 'OVER_BUDGET' : 'AT_100';
        else if (percentUsed >= 75) status = 'NEAR_75';
        else if (percentUsed >= 50) status = 'NEAR_50';

        return {
          id: b.id,
          meterName: b.meterName,
          meterCategory: b.meterCategory,
          service: b.service,
          monthlyBudget: Number(b.monthlyBudget),
          billingCurrency: b.billingCurrency,
          alertEmail: b.alertEmail,
          isActive: b.isActive,
          currentMonthSpend: Math.round(currentSpend * 100) / 100,
          percentUsed: Math.round(percentUsed * 10) / 10,
          status,
          evaluationMonth: currentMonth,
          lastNotifiedThreshold: b.lastNotifiedThreshold,
          lastNotifiedDate: b.lastNotifiedDate,
          createdAt: b.createdAt.toISOString(),
          updatedAt: b.updatedAt.toISOString(),
        };
      })
    );

    res.json(enriched);
  } catch (err: any) {
    console.error('Error fetching meter budgets:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 6. Create or update a meter budget
router.post('/meter-budgets', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }
    await ensureAlertTablesExist(prisma);
    const { meterName, monthlyBudget, alertEmail, meterCategory, service } = req.body;

    if (!meterName || typeof meterName !== 'string' || !meterName.trim()) {
      return res.status(400).json({ error: 'INVALID_METER', message: 'Meter name is required.' });
    }
    const budgetNum = Number(monthlyBudget);
    if (!Number.isFinite(budgetNum) || budgetNum <= 0) {
      return res.status(400).json({ error: 'INVALID_BUDGET', message: 'Monthly budget must be a positive number.' });
    }
    if (!alertEmail || typeof alertEmail !== 'string' || !alertEmail.includes('@')) {
      return res.status(400).json({ error: 'INVALID_EMAIL', message: 'A valid alert email is required.' });
    }

    const created = await prisma.azureMeterBudget.create({
      data: {
        meterName: meterName.trim(),
        meterCategory: meterCategory ? String(meterCategory).trim() : null,
        service: service ? String(service).trim() : null,
        monthlyBudget: budgetNum.toFixed(2),
        billingCurrency: 'INR',
        alertEmail: alertEmail.trim().toLowerCase(),
        isActive: true,
      },
    });

    res.status(201).json({ success: true, budget: created });
  } catch (err: any) {
    console.error('Error creating meter budget:', err.message);
    res.status(500).json({ error: 'DB_ERROR', message: err.message });
  }
});

// 7. Delete a meter budget
router.delete('/meter-budgets/:id', async (req: Request, res: Response) => {
  try {
    if (!prisma) {
      return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
    }
    await ensureAlertTablesExist(prisma);
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'INVALID_ID' });
    }
    await prisma.azureMeterBudget.delete({
      where: { id },
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting meter budget:', err.message);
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
        const activeSubRecords = await prisma.azureReportBySubscription.findMany({
          where: { reportRunId },
          orderBy: { cost: 'desc' },
        });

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

        const budgets = await prisma.azureSubscriptionBudget.findMany();
        const rolledUpBudgets = rollUpActiveBudgetsBySubscription(budgets);

        const budgetedSubIdSet = new Set(rolledUpBudgets.map((b) => normKey(b.subscriptionId)));
        const budgetedKeySet = new Set<string>();
        for (const b of rolledUpBudgets) {
          if (b.subscriptionId) budgetedKeySet.add(normKey(b.subscriptionId));
          if (b.subscriptionName) budgetedKeySet.add(normKey(b.subscriptionName));
        }

        const permDeniedKeySet = new Set<string>();
        for (const b of budgets) {
          if (b.status !== 'PERMISSION_DENIED' && b.status !== 'ERROR') continue;
          const subIdKey = normKey(b.subscriptionId);
          if (budgetedSubIdSet.has(subIdKey)) continue;
          if (b.subscriptionId) permDeniedKeySet.add(subIdKey);
          if (b.subscriptionName) permDeniedKeySet.add(normKey(b.subscriptionName));
        }

        let budgetedInMonth = 0;
        let permDeniedInMonth = 0;
        let unbudgetedInMonth = 0;
        for (const sub of distinctMonthSubs) {
          const k = normKey(sub);
          if (budgetedKeySet.has(k)) budgetedInMonth++;
          else if (permDeniedKeySet.has(k)) permDeniedInMonth++;
          else unbudgetedInMonth++;
        }

        const totalBudgetAmount = rolledUpBudgets.reduce(
          (sum, b) => sum + b.monthlyLimit,
          0
        );

        return res.json({
          rootAccount: {
            id: 'azure-root',
            name: 'Azure Subscriptions (Consolidated)',
            accountId: 'azure-root',
          },
          selectedMonth: effectiveMonth,
          totalAccounts: distinctMonthSubs.length,
          budgetedAccounts: budgetedInMonth,
          unbudgetedAccounts: unbudgetedInMonth,
          permissionDeniedAccounts: permDeniedInMonth,
          totalBudgetedSpend: Math.round(totalBudgetAmount * 100) / 100,
          activeSpend: Math.round(currentMonthSpend * 100) / 100,
          currency: 'INR',
        });
      }

      case 'budgets_overview': {
        const [budgets, allSubRecords] = await Promise.all([
          prisma.azureSubscriptionBudget.findMany({
            where: { status: 'BUDGETED' },
            orderBy: { amount: 'desc' },
          }),
          prisma.azureReportBySubscription.findMany({
            where: { reportRunId },
          }),
        ]);

        const effectiveMonth = targetMonth || getLatestMonth(allSubRecords);
        const spendMap = new Map<string, number>();
        for (const s of allSubRecords) {
          if (effectiveMonth && s.month !== effectiveMonth) continue;
          const k = normKey(s.subscription);
          spendMap.set(k, (spendMap.get(k) || 0) + Number(s.cost));
        }

        const rolledUpBudgets = rollUpActiveBudgetsBySubscription(budgets).sort(
          (a, b) => b.monthlyLimit - a.monthlyLimit
        );

        const mapped = rolledUpBudgets.map((b) => {
          const actualSpend =
            spendMap.get(normKey(b.subscriptionId)) ??
            spendMap.get(normKey(b.subscriptionName)) ??
            0;
          const limit = b.monthlyLimit;
          const percentUsed = limit > 0 ? Math.round((actualSpend / limit) * 1000) / 10 : 0;

          let status = 'On Track';
          if (percentUsed > 100) {
            status = 'Exceeded';
          } else if (percentUsed >= 80) {
            status = 'Warning';
          }

          return {
            'Linked Account': b.subscriptionName || b.subscriptionId,
            'Account ID': b.subscriptionId,
            'Budget Name': b.budgetName || 'Default Budget',
            'Budget Limit': Math.round(limit * 100) / 100,
            'Actual Spend': Math.round(actualSpend * 100) / 100,
            '% Utilized': percentUsed,
            Status: status,
            'Permission Error': b.errorMessage || '',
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

        const rolledUpBudgets = rollUpActiveBudgetsBySubscription(budgets);
        const budgetedKeys = new Set<string>();
        for (const b of rolledUpBudgets) {
          if (b.subscriptionId) budgetedKeys.add(normKey(b.subscriptionId));
          if (b.subscriptionName) budgetedKeys.add(normKey(b.subscriptionName));
        }

        const permDeniedMap = new Map<string, string>();
        const subIdByName = new Map<string, string>();
        for (const b of budgets) {
          if (b.subscriptionName && b.subscriptionId && !subIdByName.has(normKey(b.subscriptionName))) {
            subIdByName.set(normKey(b.subscriptionName), b.subscriptionId);
          }
          if (b.status !== 'PERMISSION_DENIED' && b.status !== 'ERROR') continue;
          const subIdKey = normKey(b.subscriptionId);
          const subNameKey = normKey(b.subscriptionName);
          if (budgetedKeys.has(subIdKey) || (subNameKey && budgetedKeys.has(subNameKey))) continue;
          const errMsg = b.errorMessage || '';
          if (subIdKey) permDeniedMap.set(subIdKey, errMsg);
          if (subNameKey) permDeniedMap.set(subNameKey, errMsg);
        }

        const mapped = activeSubRecords
          .filter((s) => !budgetedKeys.has(normKey(s.subscription)))
          .map((s) => {
            const k = normKey(s.subscription);
            const isPermDenied = permDeniedMap.has(k);
            return {
              'Linked Account': s.subscription,
              'Account ID': subIdByName.get(k) || s.subscription,
              Cost: Math.round(Number(s.cost) * 100) / 100,
              Status: isPermDenied ? 'Permission Denied' : 'Unbudgeted',
              'Error Message':
                permDeniedMap.get(k) || 'No active Azure budget defined for this subscription.',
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

    const latestRun = await getLatestAzureReportRun();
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
    if (records.length === 0) {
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
        if (b.subscriptionId) budgetedSubKeys.add(normKey(b.subscriptionId));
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

    const rawAccounts = subNames.map((name, idx) => {
      const currRec = records.find((r) => r.subscription === name && r.month === effectiveMonth);
      const prevRec = records.find((r) => r.subscription === name && r.month === prevMonthStr);
      const currentSpend = currRec ? currRec.cost : 0;
      const previousSpend = prevRec ? prevRec.cost : 0;
      const diff = currentSpend - previousSpend;
      const momChangePercent = previousSpend > 0 ? Number(((diff / previousSpend) * 100).toFixed(1)) : 0;

      const key = normKey(name);
      const hasBudget = budgetedSubKeys.has(key);
      const budgetStatus: 'Budgeted' | 'Unbudgeted' = hasBudget ? 'Budgeted' : 'Unbudgeted';
      const subId =
        subRealIdMap.get(key) ||
        budgetSubIdMap.get(key) ||
        (name.startsWith('/subscriptions/') ? name : `sub-${idx + 1}`);
      const topCostDriver =
        subTopDriverMax.get(key)?.service ||
        subTopDriverMax.get(normKey(subId))?.service ||
        (currentSpend > 0 ? 'Azure Services' : 'None recorded');

      return {
        linkedAccountId: subId,
        accountName: name,
        status: 'ACTIVE',
        selectedMonth: effectiveMonth,
        currentSpend: Number(currentSpend.toFixed(2)),
        previousSpend: Number(previousSpend.toFixed(2)),
        momChangePercent,
        hasBudget,
        budgetStatus,
        topCostDriver,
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
        if (acc.hasBudget) {
          existing.hasBudget = true;
          existing.budgetStatus = 'Budgeted';
        }
        if (existing.topCostDriver === 'None recorded' && acc.topCostDriver !== 'None recorded') {
          existing.topCostDriver = acc.topCostDriver;
        }
      }
    }

    const accounts = Array.from(mergedById.values());
    accounts.sort((a, b) => b.currentSpend - a.currentSpend);

    return res.json({
      rootAccount: {
        id: 'azure-root',
        name: 'Coforge Limited',
        azureBillingAccountId: '46422962',
      },
      selectedMonth: effectiveMonth,
      totalLinkedAccounts: accounts.length,
      activeAccountsCount: accounts.length,
      suspendedAccountsCount: 0,
      budgetedCount: accounts.filter((a) => a.hasBudget).length,
      unbudgetedCount: accounts.filter((a) => !a.hasBudget).length,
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
    const latestRun = await getLatestAzureReportRun();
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

    if (records.length === 0) {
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
    const matchesBudgetSub = (b: typeof budgets[number]) =>
      b.subscriptionId.toLowerCase() === linkedAccountId.toLowerCase() ||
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
      (resolvedName && r.subscription.toLowerCase() === resolvedName.toLowerCase())
    );
    if (subRecord) {
      resolvedName = subRecord.subscription;
    }

    // Final resolution: never force a hardcoded default migration subscription
    const accountName = resolvedName || decodeURIComponent(linkedAccountId);
    const cleanSubId = resolvedId || linkedAccountId;

    // Historical spend strictly filtered by resolved subscription
    const historicalMonthlySpend = records
      .filter((r) => r.subscription.toLowerCase() === accountName.toLowerCase())
      .slice(-6)
      .map((r) => ({
        month: r.month,
        cost: Number(r.cost.toFixed(2)),
      }));

    const currRec = records.find((r) => r.subscription.toLowerCase() === accountName.toLowerCase() && r.month === effectiveMonth);
    const prevRec = records.find((r) => r.subscription.toLowerCase() === accountName.toLowerCase() && r.month === prevMonthStr);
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
    if (prisma) {
      try {
        const subFilter = {
          OR: [
            { subscriptionId: cleanSubId },
            { subscriptionName: accountName },
          ],
          ...ACTIVE_USAGE_WHERE,
        };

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
              subscription: accountName,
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
      } catch (dbErr) {
        console.warn('DB query fallback for services/regions:', dbErr);
      }
    }

    // Tier 2: Try reading detailed services/regions from usage-details.json (scoped strictly to this subscription)
    if (services.length === 0 && regions.length === 0) {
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

    // Tier 3: CSV fallback reports if this subscription is the primary or matches
    if (regions.length === 0 && (subNames.length <= 1 || accountName.toLowerCase().includes('migration'))) {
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

    if (services.length === 0 && (subNames.length <= 1 || accountName.toLowerCase().includes('migration'))) {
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

    const hasBudget = matchedBudget ? matchedBudget.status === 'BUDGETED' : false;
    const budgetStatus: 'Budgeted' | 'Unbudgeted' = hasBudget ? 'Budgeted' : 'Unbudgeted';
    const topCostDriver = services[0]?.service || (currentSpend > 0 ? 'Cloud Infrastructure' : 'None recorded');

    return res.json({
      account: {
        linkedAccountId: cleanSubId,
        accountName,
        status: 'ACTIVE',
        rootAccount: {
          id: 'azure-root',
          name: 'Coforge Limited',
          azureBillingAccountId: '46422962',
        },
      },
      selectedMonth: effectiveMonth,
      financials: {
        currentMonth: effectiveMonth,
        currentSpend: Number(currentSpend.toFixed(2)),
        previousSpend: Number(previousSpend.toFixed(2)),
        momChangePercent,
        historicalMonthlySpend,
      },
      variance: {
        mean: Number(mean.toFixed(2)),
        stdDev: Number(stdDev.toFixed(2)),
        min: costs.length > 0 ? Math.min(...costs) : currentSpend,
        max: costs.length > 0 ? Math.max(...costs) : currentSpend,
        latestVsMeanPct: mean > 0 ? Number((((currentSpend - mean) / mean) * 100).toFixed(1)) : 0,
        volatilityCategory: stdDev / (mean || 1) > 0.5 ? 'Volatile' : 'Moderate',
      },
      governance: {
        hasBudget,
        status: budgetStatus,
        topCostDriver,
      },
      liveAzure: {
        available: services.length > 0 || regions.length > 0,
        services,
        regions,
        resourceGroups,
      },
    });
  } catch (err: any) {
    console.error('Error in Azure /linked-accounts/:linkedAccountId:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

export default router;
