import 'dotenv/config';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import azureRoutes, {
  isActiveBudget,
  normalizeMonthlyBudgetLimit,
  rollUpActiveBudgetsBySubscription,
} from './azure.ts';
import inventoryRoutes from './inventory.ts';
import { getCloudAccountsUsage } from '../services/accountBudgetService.ts';
import { prisma } from '../db.ts';

function runUnitTests() {
  const now = new Date('2026-11-30T12:00:00Z');

  assert.equal(normalizeMonthlyBudgetLimit(1200, 'Monthly'), 1200);
  assert.equal(normalizeMonthlyBudgetLimit(1200, 'Annually'), 100);
  assert.equal(normalizeMonthlyBudgetLimit(900, 'Quarterly'), 300);

  assert.equal(
    isActiveBudget({ status: 'BUDGETED', amount: 500, endDate: new Date('2027-01-01T00:00:00Z') }, now),
    true
  );
  assert.equal(
    isActiveBudget({ status: 'BUDGETED', amount: 500, endDate: new Date('2026-10-01T00:00:00Z') }, now),
    false
  );
  assert.equal(isActiveBudget({ status: 'BUDGETED', amount: 0, endDate: null }, now), false);
  assert.equal(isActiveBudget({ status: 'UNBUDGETED', amount: 500, endDate: null }, now), false);

  const rolled = rollUpActiveBudgetsBySubscription(
    [
      {
        subscriptionId: '/subscriptions/sub-1',
        subscriptionName: 'Sub One',
        budgetName: 'annual-cap',
        amount: 24000,
        timeGrain: 'Annually',
        endDate: new Date('2027-01-01T00:00:00Z'),
        status: 'BUDGETED',
      },
      {
        subscriptionId: '/subscriptions/sub-1',
        subscriptionName: 'Sub One',
        budgetName: 'monthly-cap',
        amount: 5000,
        timeGrain: 'Monthly',
        endDate: new Date('2027-01-01T00:00:00Z'),
        status: 'BUDGETED',
      },
      {
        subscriptionId: '/subscriptions/sub-1',
        subscriptionName: 'Sub One',
        budgetName: 'expired-cap',
        amount: 99999,
        timeGrain: 'Monthly',
        endDate: new Date('2025-01-01T00:00:00Z'),
        status: 'BUDGETED',
      },
      {
        subscriptionId: '/subscriptions/sub-2',
        subscriptionName: 'Sub Two',
        budgetName: '_UNBUDGETED_',
        amount: null,
        timeGrain: 'Monthly',
        endDate: null,
        status: 'UNBUDGETED',
      },
    ],
    now
  );

  assert.equal(rolled.length, 1);
  assert.equal(rolled[0].subscriptionId, '/subscriptions/sub-1');
  assert.equal(rolled[0].monthlyLimit, 5000);
  assert.equal(rolled[0].budgetCount, 2);
  assert.equal(rolled[0].budgetName, 'monthly-cap (+1 more)');
  console.log('✓ Unit tests for Azure budget rollup passed.');
}

async function getJson(baseUrl: string, routePath: string) {
  const res = await fetch(`${baseUrl}${routePath}`);
  const body = await res.json();
  return { status: res.status, body };
}

async function runDbAndRouteTests() {
  if (!process.env.DATABASE_URL || !prisma) {
    console.log('ℹ️ DATABASE_URL not configured; skipping live DB/route self-check.');
    return;
  }

  // 1. DB invariants: zero mixed-status subs and zero recoverable null names
  const budgets = await prisma.azureSubscriptionBudget.findMany();
  const statusBySub = new Map<string, Set<string>>();
  for (const b of budgets) {
    const s = statusBySub.get(b.subscriptionId) || new Set<string>();
    s.add(b.status);
    statusBySub.set(b.subscriptionId, s);
  }
  const mixed = Array.from(statusBySub.entries()).filter(([, s]) => s.size > 1);
  assert.equal(mixed.length, 0, `Found mixed statuses in azure_subscription_budgets: ${JSON.stringify(mixed)}`);

  const nullNameSubIds = [
    ...new Set(budgets.filter((b) => !b.subscriptionName).map((b) => b.subscriptionId)),
  ];
  if (nullNameSubIds.length > 0) {
    const recoverable = await prisma.azureUsageRecord.findMany({
      where: {
        subscriptionId: { in: nullNameSubIds },
        subscriptionName: { not: null },
        isDuplicateOfEarlierRow: false,
        isSupersededByLaterRow: false,
      },
      select: { subscriptionId: true, subscriptionName: true },
    });
    const nonBlankRecoverable = recoverable.filter((r) => r.subscriptionName && r.subscriptionName.trim());
    assert.equal(
      nonBlankRecoverable.length,
      0,
      `Found null subscriptionName in budgets with known usage names: ${JSON.stringify(nonBlankRecoverable)}`
    );
  }

  const app = express();
  app.use(express.json());
  app.use('/api/azure', azureRoutes);
  app.use('/api/inventory', inventoryRoutes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 2. Dataset schema checks (all 6 fixed datasets)
    for (const ds of [
      'by_region',
      'cost_concentration_pareto',
      'anomaly_flags',
      'new_services_by_month',
      'forecast_next_month',
      'volatility',
    ]) {
      const res = await getJson(baseUrl, `/api/azure/dataset/${ds}`);
      assert.equal(res.status, 200, `${ds} returned ${res.status}`);
      assert.ok(Array.isArray(res.body) && res.body.length > 0, `${ds} should be non-empty array`);
      for (const row of res.body) {
        assert.ok(
          !Object.values(row).some((v) => v === undefined),
          `${ds} returned undefined field value`
        );
      }
    }

    // 3. Governance / Budgets / Unbudgeted invariants across ALL months + default
    const mtRes = await getJson(baseUrl, '/api/azure/dataset/monthly_totals');
    assert.equal(mtRes.status, 200);
    const months = (mtRes.body as Array<{ Month: string }>).map((r) => r.Month).sort();
    assert.ok(months.length > 0, 'monthly_totals must not be empty');
    const latestMonth = months[months.length - 1];

    const gsDefault = await getJson(baseUrl, '/api/azure/dataset/governance_summary');
    const gsLatest = await getJson(baseUrl, `/api/azure/dataset/governance_summary?month=${latestMonth}`);
    assert.deepEqual(gsDefault.body, gsLatest.body, 'governance_summary default must match latest month');

    const boDefault = await getJson(baseUrl, '/api/azure/dataset/budgets_overview');
    const boLatest = await getJson(baseUrl, `/api/azure/dataset/budgets_overview?month=${latestMonth}`);
    assert.deepEqual(boDefault.body, boLatest.body, 'budgets_overview default must match latest month');

    const uaDefault = await getJson(baseUrl, '/api/azure/dataset/unbudgeted_accounts');
    const uaLatest = await getJson(baseUrl, `/api/azure/dataset/unbudgeted_accounts?month=${latestMonth}`);
    assert.deepEqual(uaDefault.body, uaLatest.body, 'unbudgeted_accounts default must match latest month');

    for (const month of months) {
      const gs = await getJson(baseUrl, `/api/azure/dataset/governance_summary?month=${month}`);
      const bo = await getJson(baseUrl, `/api/azure/dataset/budgets_overview?month=${month}`);
      const ua = await getJson(baseUrl, `/api/azure/dataset/unbudgeted_accounts?month=${month}`);

      assert.equal(gs.status, 200);
      assert.equal(bo.status, 200);
      assert.equal(ua.status, 200);

      assert.equal(
        gs.body.budgetedAccounts + gs.body.unbudgetedAccounts + gs.body.permissionDeniedAccounts,
        gs.body.totalAccounts,
        `governance_summary bucket mismatch for ${month}`
      );

      const boRows = bo.body as Array<Record<string, any>>;
      const uaRows = ua.body as Array<Record<string, any>>;
      const boIds = boRows.map((r) => String(r['Account ID']).toLowerCase());
      assert.equal(boIds.length, new Set(boIds).size, `Duplicate Account IDs in budgets_overview for ${month}`);

      const boIdSet = new Set(boIds);
      const boNameSet = new Set(boRows.map((r) => String(r['Linked Account']).toLowerCase()));
      const overlap = uaRows.filter(
        (r) =>
          boIdSet.has(String(r['Account ID']).toLowerCase()) ||
          boNameSet.has(String(r['Linked Account']).toLowerCase())
      );
      assert.equal(overlap.length, 0, `Budgeted/unbudgeted overlap in ${month}: ${JSON.stringify(overlap)}`);

      assert.equal(
        uaRows.length,
        gs.body.unbudgetedAccounts + gs.body.permissionDeniedAccounts,
        `unbudgeted_accounts count mismatch in ${month}`
      );
    }

    // 4. Linked accounts & subscription detail
    const la = await getJson(baseUrl, `/api/azure/linked-accounts?month=${latestMonth}`);
    assert.equal(la.status, 200);
    const laAccounts = la.body.accounts as Array<any>;
    const drivers = new Set(laAccounts.map((a) => a.topCostDriver));
    assert.ok(drivers.size > 1, 'linked-accounts topCostDriver must vary per subscription');
    const subPathIds = laAccounts
      .map((a) => String(a.linkedAccountId))
      .filter((id) => id.startsWith('/subscriptions/'));
    assert.equal(subPathIds.length, new Set(subPathIds.map((id) => id.toLowerCase())).size, 'Duplicate /subscriptions/ IDs in linked-accounts');

    const msFabric = await getJson(
      baseUrl,
      `/api/azure/linked-accounts/${encodeURIComponent('/subscriptions/f4a93de3-431e-41c7-a854-adf5ba7e9f9d')}?month=${latestMonth}`
    );
    assert.equal(msFabric.status, 200);
    const svcs = (msFabric.body.liveAzure?.services || []) as Array<any>;
    assert.ok(svcs.length > 0 && svcs.every((s) => s.previousCost !== undefined && s.momChangePercent !== undefined));

    const zeroSpendAcc = laAccounts.find((a) => a.currentSpend === 0);
    assert.ok(zeroSpendAcc, 'Expected at least one zero-spend subscription in latest month');
    const zeroDetail = await getJson(
      baseUrl,
      `/api/azure/linked-accounts/${encodeURIComponent(zeroSpendAcc.linkedAccountId)}?month=${latestMonth}`
    );
    assert.equal(zeroDetail.status, 200);
    assert.equal(zeroDetail.body.financials.currentSpend, 0, 'Zero-spend sub must not fall back to historical spend');

    // 5. Inventory Azure mapping & MoM
    const inv = await getJson(baseUrl, `/api/inventory?cloud=azure&month=${latestMonth}`);
    assert.equal(inv.status, 200);
    const invItems = (inv.body.data || []) as Array<any>;
    assert.ok(invItems.length > 0, 'Inventory should return Azure resources');
    assert.ok(new Set(invItems.map((i) => i.accountOrSubscription)).size > 1, 'Inventory should preserve distinct subscriptions');
    assert.ok(new Set(invItems.map((i) => i.momChangePercent)).size > 1, 'Inventory MoM should not be hardcoded');

    // 6. POST /api/azure/budgets/sync registration
    const hasSyncRoute = (azureRoutes as any).stack.some(
      (l: any) => l.route?.path === '/budgets/sync' && l.route?.methods?.post
    );
    assert.equal(hasSyncRoute, true, 'POST /api/azure/budgets/sync must be registered');

    // 7. accountBudgetService sibling check (must not stamp 264a9a65-... onto Service now)
    const azureUsage = await getCloudAccountsUsage('azure', latestMonth);
    const serviceNow = azureUsage.find((a) => a.accountName.toLowerCase() === 'service now');
    if (serviceNow) {
      assert.notEqual(
        serviceNow.accountId.toLowerCase(),
        '264a9a65-67ad-4a39-b124-c41d21aee101',
        'Service now must not receive Migration defaultGuid'
      );
      assert.equal(
        serviceNow.accountId.toLowerCase(),
        '/subscriptions/de9a6927-f3e3-45e4-9ee4-928d6294c975'
      );
    }

    console.log(`✓ All live DB & Azure API regression assertions passed across ${months.length} months.`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    });
    await prisma.$disconnect();
  }
}

runUnitTests();
runDbAndRouteTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('✗ Azure self-check failed:', err);
    process.exit(1);
  });
