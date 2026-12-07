/**
 * src/fetch_data/sync-azure-budgets.ts
 *
 * Rate-limit-safe Azure ARM Budgets synchronizer with permission detection.
 * Fetches management-configured budgets from Azure Consumption API and caches them in SQL Server.
 */

import { DefaultAzureCredential } from '@azure/identity';
import { getPrismaClient, disconnectDb } from '../azure_cost_report/db.ts';
import { ensureAlertTablesExist } from '../server/db-alert-tables.ts';

const ARM_API_VERSION = '2023-05-01';
const DELAY_BETWEEN_CALLS_MS = 150;
const SYNC_CONCURRENCY = 5;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseAzureBudgetScope(budgetId?: string | null): {
    scopeType: 'SUBSCRIPTION' | 'RESOURCE_GROUP';
    resourceGroup: string | null;
} {
    const m = String(budgetId || '').match(/\/resourceGroups\/([^/]+)\//i);
    return m
        ? { scopeType: 'RESOURCE_GROUP', resourceGroup: m[1] }
        : { scopeType: 'SUBSCRIPTION', resourceGroup: null };
}

function sentinelBudgetResourceId(subId: string, sentinelName: string): string {
    return `${subId.trim().toLowerCase()}/${sentinelName.toLowerCase()}`.slice(0, 450);
}

async function upsertSentinelBudgetRow(
    prisma: any,
    sub: { subscriptionId: string; subscriptionName: string | null },
    budgetName: string,
    status: string,
    errorMessage: string | null
) {
    const budgetResourceId = sentinelBudgetResourceId(sub.subscriptionId, budgetName);
    await prisma.azureSubscriptionBudget.upsert({
        where: { budgetResourceId },
        update: {
            subscriptionName: sub.subscriptionName,
            budgetName,
            scopeType: 'SUBSCRIPTION',
            resourceGroup: null,
            category: 'Cost',
            filterJson: null,
            amount: null,
            azureCurrentSpend: null,
            azureForecastSpend: null,
            status,
            errorMessage,
            lastSyncedAt: new Date(),
        },
        create: {
            subscriptionId: sub.subscriptionId,
            subscriptionName: sub.subscriptionName,
            budgetName,
            budgetResourceId,
            scopeType: 'SUBSCRIPTION',
            resourceGroup: null,
            category: 'Cost',
            status,
            errorMessage,
        },
    });
    await prisma.azureSubscriptionBudget.deleteMany({
        where: {
            subscriptionId: sub.subscriptionId,
            budgetResourceId: { not: budgetResourceId },
        },
    });
}

export interface BudgetSyncResult {
    totalSubscriptions: number;
    budgetedCount: number;
    unbudgetedCount: number;
    permissionDeniedCount: number;
    wrongTenantCount: number;
    notFoundCount: number;
    errorCount: number;
}

export async function syncAzureBudgets(options: { dryRun?: boolean } = {}): Promise<BudgetSyncResult> {
    const prisma = getPrismaClient();
    await ensureAlertTablesExist(prisma);

    const result: BudgetSyncResult = {
        totalSubscriptions: 0,
        budgetedCount: 0,
        unbudgetedCount: 0,
        permissionDeniedCount: 0,
        wrongTenantCount: 0,
        notFoundCount: 0,
        errorCount: 0,
    };

    console.log('[Azure Budget Sync] Starting rate-limit-safe Azure Budgets synchronization...');

    // 1. Fetch active subscriptions from existing FOCUS usage records (preferring non-null names)
    const subRecords = await prisma.azureUsageRecord.findMany({
        where: {
            isDuplicateOfEarlierRow: false,
            isSupersededByLaterRow: false,
            OR: [{ ingestionRunId: null }, { ingestionRun: { status: 'success' } }],
        },
        select: { subscriptionId: true, subscriptionName: true },
        distinct: ['subscriptionId', 'subscriptionName'],
    });

    const subNameById = new Map<string, string | null>();
    for (const s of subRecords) {
        if (!s.subscriptionId || s.subscriptionId === 'unknown') continue;
        const existing = subNameById.get(s.subscriptionId);
        if (existing === undefined || (!existing && s.subscriptionName)) {
            subNameById.set(s.subscriptionId, s.subscriptionName || null);
        }
    }
    const subscriptions = Array.from(subNameById.entries()).map(([subscriptionId, subscriptionName]) => ({
        subscriptionId,
        subscriptionName,
    }));
    result.totalSubscriptions = subscriptions.length;

    if (subscriptions.length === 0) {
        console.log('[Azure Budget Sync] No active subscriptions found in azure_usage_records.');
        return result;
    }

    console.log(`[Azure Budget Sync] Found ${subscriptions.length} active subscriptions to check.`);

    if (options.dryRun) {
        console.log('[Azure Budget Sync] Dry-run mode enabled; skipping external ARM API calls.');
        return result;
    }

    // 2. Obtain ARM access token using DefaultAzureCredential
    let token: string | null = null;
    try {
        const credential = new DefaultAzureCredential();
        const tokenResponse = await credential.getToken('https://management.azure.com/.default');
        token = tokenResponse.token;
    } catch (err: any) {
        console.warn(`[Azure Budget Sync] Could not acquire Azure token: ${err.message}`);
        console.warn('[Azure Budget Sync] Marking subscriptions as PERMISSION_DENIED due to missing Azure credentials.');
        
        for (const sub of subscriptions) {
            await upsertSentinelBudgetRow(
                prisma,
                sub,
                '_PERMISSION_DENIED_',
                'PERMISSION_DENIED',
                `Credential authentication failed: ${err.message.slice(0, 500)}`
            );
            result.permissionDeniedCount += 1;
        }
        return result;
    }

    // 3. Query subscriptions with bounded concurrency & 429 retry
    let nextIdx = 0;
    async function worker() {
        while (true) {
            const idx = nextIdx++;
            if (idx >= subscriptions.length) return;
            const sub = subscriptions[idx];
            const cleanSubId = sub.subscriptionId.replace(/^\/?subscriptions\//i, '').trim();
            const url = `https://management.azure.com/subscriptions/${cleanSubId}/providers/Microsoft.Consumption/budgets?api-version=${ARM_API_VERSION}`;

            try {
                let res: Response | null = null;
                let retries = 3;

                while (retries > 0) {
                    res = await fetch(url, {
                        headers: {
                            Authorization: `Bearer ${token}`,
                            'Content-Type': 'application/json',
                        },
                    });

                    if (res.status === 429) {
                        const retryAfter = parseInt(res.headers.get('Retry-After') || '5', 10);
                        console.warn(`[Azure Budget Sync] 429 Throttled on subscription ${sub.subscriptionId}. Waiting ${retryAfter}s...`);
                        await sleep(retryAfter * 1000);
                        retries--;
                        continue;
                    }
                    break;
                }

                if (!res) throw new Error('No HTTP response received');

                if (res.status === 403) {
                    const errBody = await res.text().catch(() => '');
                    console.warn(`[Azure Budget Sync] 🔒 Permission Denied (403) on subscription ${sub.subscriptionId}`);
                    await upsertSentinelBudgetRow(
                        prisma,
                        sub,
                        '_PERMISSION_DENIED_',
                        'PERMISSION_DENIED',
                        `Azure 403 Forbidden: Caller lacks Cost Management Reader permission. ${errBody.slice(0, 250)}`
                    );
                    result.permissionDeniedCount++;
                    await sleep(DELAY_BETWEEN_CALLS_MS);
                    continue;
                }

                if (res.status === 404) {
                    console.warn(`[Azure Budget Sync] 🕳️ Not Found (404) on subscription ${sub.subscriptionId}`);
                    await upsertSentinelBudgetRow(
                        prisma,
                        sub,
                        '_NOT_FOUND_',
                        'NOT_FOUND',
                        'Azure 404: Subscription not found (deleted or moved).'
                    );
                    result.notFoundCount++;
                    await sleep(DELAY_BETWEEN_CALLS_MS);
                    continue;
                }

                if (!res.ok) {
                    const errText = await res.text().catch(() => '');
                    if (res.status === 401 && errText.includes('InvalidAuthenticationTokenTenant')) {
                        const tenantMatch = errText.match(/tenants '([^']+)'/i);
                        const expectedTenants = tenantMatch ? ` Expected tenant(s): ${tenantMatch[1].slice(0, 120)}.` : '';
                        console.warn(`[Azure Budget Sync] 🔑 Wrong Tenant (401) on subscription ${sub.subscriptionId}`);
                        await upsertSentinelBudgetRow(
                            prisma,
                            sub,
                            '_WRONG_TENANT_',
                            'WRONG_TENANT',
                            `Azure 401 Wrong Tenant: Subscription belongs to another Entra tenant.${expectedTenants}`
                        );
                        result.wrongTenantCount++;
                    } else {
                        console.warn(`[Azure Budget Sync] ⚠️ HTTP ${res.status} on subscription ${sub.subscriptionId}: ${errText.slice(0, 150)}`);
                        await upsertSentinelBudgetRow(
                            prisma,
                            sub,
                            '_ERROR_',
                            'ERROR',
                            `HTTP ${res.status}: ${errText.slice(0, 500)}`
                        );
                        result.errorCount++;
                    }
                    await sleep(DELAY_BETWEEN_CALLS_MS);
                    continue;
                }

                const data = await res.json();
                const budgets = data?.value || [];

                if (budgets.length === 0) {
                    await upsertSentinelBudgetRow(
                        prisma,
                        sub,
                        '_UNBUDGETED_',
                        'UNBUDGETED',
                        null
                    );
                    result.unbudgetedCount++;
                } else {
                    const existingRows = await prisma.azureSubscriptionBudget.findMany({
                        where: { subscriptionId: sub.subscriptionId },
                        select: { budgetResourceId: true, amount: true },
                    });
                    const existingAmountByResId = new Map<string, number | null>(
                        existingRows.map((row: any) => [
                            String(row.budgetResourceId || '').trim().toLowerCase(),
                            row.amount !== null && row.amount !== undefined ? Number(row.amount) : null,
                        ])
                    );

                    const syncedResourceIds: string[] = [];
                    for (const b of budgets) {
                        const props = b.properties || {};
                        const { scopeType, resourceGroup } = parseAzureBudgetScope(b.id);
                        const budgetResourceId = String(b.id || `${sub.subscriptionId}/${b.name}`)
                            .trim()
                            .toLowerCase()
                            .slice(0, 450);
                        syncedResourceIds.push(budgetResourceId);

                        const category = String(props.category || 'Cost').slice(0, 32);
                        const filterJson =
                            props.filter && Object.keys(props.filter).length > 0
                                ? JSON.stringify(props.filter).slice(0, 2048)
                                : null;
                        const azureCurrentSpend =
                            props.currentSpend?.amount !== undefined && props.currentSpend?.amount !== null
                                ? String(Number(props.currentSpend.amount).toFixed(2))
                                : null;
                        const azureForecastSpend =
                            props.forecastSpend?.amount !== undefined && props.forecastSpend?.amount !== null
                                ? String(Number(props.forecastSpend.amount).toFixed(2))
                                : null;
                        const currency = String(props.currentSpend?.unit || 'INR').slice(0, 16);
                        const notifications = Object.values(props.notifications || {})
                            .map((n: any) => n.threshold)
                            .filter(Boolean);
                        const contactEmails = Array.from(
                            new Set(
                                Object.values(props.notifications || {})
                                    .flatMap((n: any) => n.contactEmails || [])
                                    .map((e: any) => String(e || '').trim().toLowerCase())
                                    .filter(Boolean)
                            )
                        );
                        const newAmount =
                            props.amount !== undefined && props.amount !== null ? Number(props.amount) : null;
                        const prevAmount = existingAmountByResId.get(budgetResourceId);
                        const amountChanged =
                            prevAmount !== undefined &&
                            prevAmount !== null &&
                            newAmount !== null &&
                            Math.abs(prevAmount - newAmount) > 0.01;

                        await prisma.azureSubscriptionBudget.upsert({
                            where: { budgetResourceId },
                            update: {
                                subscriptionId: sub.subscriptionId,
                                subscriptionName: sub.subscriptionName,
                                budgetName: b.name,
                                scopeType,
                                resourceGroup,
                                category,
                                filterJson,
                                amount: props.amount !== undefined ? String(props.amount) : null,
                                azureCurrentSpend,
                                azureForecastSpend,
                                currency,
                                timeGrain: props.timeGrain || 'Monthly',
                                startDate: props.timePeriod?.startDate ? new Date(props.timePeriod.startDate) : null,
                                endDate: props.timePeriod?.endDate ? new Date(props.timePeriod.endDate) : null,
                                thresholds: notifications.length ? JSON.stringify(notifications) : null,
                                contactEmails: contactEmails.length ? JSON.stringify(contactEmails) : null,
                                status: 'BUDGETED',
                                errorMessage: null,
                                ...(amountChanged
                                    ? {
                                          lastNotifiedThreshold: null,
                                          lastNotifiedMonth: null,
                                          lastNotifiedAt: null,
                                      }
                                    : {}),
                                lastSyncedAt: new Date(),
                            },
                            create: {
                                subscriptionId: sub.subscriptionId,
                                subscriptionName: sub.subscriptionName,
                                budgetName: b.name,
                                budgetResourceId,
                                scopeType,
                                resourceGroup,
                                category,
                                filterJson,
                                amount: props.amount !== undefined ? String(props.amount) : null,
                                azureCurrentSpend,
                                azureForecastSpend,
                                currency,
                                timeGrain: props.timeGrain || 'Monthly',
                                startDate: props.timePeriod?.startDate ? new Date(props.timePeriod.startDate) : null,
                                endDate: props.timePeriod?.endDate ? new Date(props.timePeriod.endDate) : null,
                                thresholds: notifications.length ? JSON.stringify(notifications) : null,
                                contactEmails: contactEmails.length ? JSON.stringify(contactEmails) : null,
                                status: 'BUDGETED',
                            },
                        });
                    }
                    await prisma.azureSubscriptionBudget.deleteMany({
                        where: {
                            subscriptionId: sub.subscriptionId,
                            budgetResourceId: { notIn: syncedResourceIds },
                        },
                    });
                    result.budgetedCount++;
                    console.log(`[Azure Budget Sync] ✓ Synced ${budgets.length} budget(s) for ${sub.subscriptionName || sub.subscriptionId}`);
                }

                await sleep(DELAY_BETWEEN_CALLS_MS);
            } catch (subErr: any) {
                console.error(`[Azure Budget Sync] Error querying subscription ${sub.subscriptionId}:`, subErr.message);
                result.errorCount++;
            }
        }
    }

    const workerCount = Math.min(SYNC_CONCURRENCY, subscriptions.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    console.log('[Azure Budget Sync] Synchronization completed:', result);
    return result;
}

// Runnable CLI entrypoint
if (process.argv[1]?.endsWith('sync-azure-budgets.ts')) {
    const isDryRun = process.argv.includes('--dry-run');
    syncAzureBudgets({ dryRun: isDryRun })
        .then(() => disconnectDb())
        .catch((e) => {
            console.error('[Azure Budget Sync] Fatal failure:', e);
            disconnectDb().finally(() => process.exit(1));
        });
}
