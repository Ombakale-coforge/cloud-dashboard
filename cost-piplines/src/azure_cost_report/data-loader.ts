import { getPrismaClient } from './db.ts';
import { logger } from './config.ts';
import { UsageTransaction } from './types.ts';

export function normalizeTransaction(record: {
    usageMonth: string;
    effectiveCost: any;
    billedCost: any;
    subscriptionName: string | null;
    subscriptionId: string;
    resourceGroup: string | null;
    service: string;
    chargeType: string | null;
    meterName: string | null;
    meterId: string | null;
    meterCategory: string | null;
    region: string | null;
    pricingModel: string | null;
    resourceName: string | null;
    isCreditEligible: boolean | number | null;
}): UsageTransaction {
    const rawCost = record.effectiveCost !== null && record.effectiveCost !== undefined
        ? Number(record.effectiveCost)
        : Number(record.billedCost ?? 0);

    const cost = Number.isFinite(rawCost) ? rawCost : 0;
    const creditEligible =
        record.isCreditEligible === true || record.isCreditEligible === 1
            ? 'Yes'
            : record.isCreditEligible === false || record.isCreditEligible === 0
                ? 'No'
                : 'Unknown';

    return {
        month: record.usageMonth.trim(),
        cost,
        subscription: (record.subscriptionName || record.subscriptionId || 'Unknown Subscription').trim().slice(0, 255),
        resourceGroup: (record.resourceGroup || 'Unassigned').trim().slice(0, 255),
        consumedService: (record.service || 'Unknown Service').trim().slice(0, 255),
        chargeType: (record.chargeType || 'Unknown').trim().slice(0, 64),
        meter: (record.meterName || record.meterId || 'Unknown Meter').trim().slice(0, 255),
        meterCategory: (record.meterCategory || 'Uncategorized').trim().slice(0, 255),
        location: (record.region || 'Unknown').trim().slice(0, 128),
        pricingModel: (record.pricingModel || 'Unknown').trim().slice(0, 64),
        resourceName: (record.resourceName || 'Unassigned').trim().slice(0, 255),
        creditEligible,
    };
}

export async function loadActiveUsageRecords(prisma = getPrismaClient()): Promise<UsageTransaction[]> {
    logger.info('Querying active usage records aggregated by month & dimensions (azure_usage_records)...');

    const records: Array<{
        usageMonth: string;
        effectiveCost: any;
        billedCost: any;
        subscriptionName: string | null;
        subscriptionId: string;
        resourceGroup: string | null;
        service: string;
        chargeType: string | null;
        meterName: string | null;
        meterId: string | null;
        meterCategory: string | null;
        region: string | null;
        pricingModel: string | null;
        resourceName: string | null;
        isCreditEligible: boolean | number | null;
        sourceRowCount: number | bigint;
    }> = await prisma.$queryRawUnsafe(`
        SELECT
            r.[usage_month] AS usageMonth,
            SUM(COALESCE(r.[effective_cost], r.[billed_cost], 0)) AS effectiveCost,
            CAST(0 AS DECIMAL(18, 6)) AS billedCost,
            r.[subscription_name] AS subscriptionName,
            r.[subscription_id] AS subscriptionId,
            r.[resource_group] AS resourceGroup,
            r.[service] AS service,
            r.[charge_type] AS chargeType,
            r.[meter_name] AS meterName,
            r.[meter_id] AS meterId,
            r.[meter_category] AS meterCategory,
            r.[region] AS region,
            r.[pricing_model] AS pricingModel,
            r.[resource_name] AS resourceName,
            r.[is_credit_eligible] AS isCreditEligible,
            COUNT(*) AS sourceRowCount
        FROM [dbo].[azure_usage_records] r
        LEFT JOIN [dbo].[azure_ingestion_runs] ir ON r.[ingestion_run_id] = ir.[id]
        WHERE r.[is_duplicate_of_earlier_row] = 0
          AND r.[is_superseded_by_later_row] = 0
          AND (r.[ingestion_run_id] IS NULL OR ir.[status] = 'success')
        GROUP BY
            r.[usage_month],
            r.[subscription_name],
            r.[subscription_id],
            r.[resource_group],
            r.[service],
            r.[charge_type],
            r.[meter_name],
            r.[meter_id],
            r.[meter_category],
            r.[region],
            r.[pricing_model],
            r.[resource_name],
            r.[is_credit_eligible]
        ORDER BY r.[usage_month] ASC
    `);

    if (!records.length) {
        logger.warn('No active usage records found in azure_usage_records.');
        return [];
    }

    let totalSourceRows = 0;
    const monthSet = new Set<string>();
    const transactions: UsageTransaction[] = new Array(records.length);
    for (let i = 0; i < records.length; i++) {
        totalSourceRows += Number(records[i].sourceRowCount ?? 0);
        const tx = normalizeTransaction(records[i]);
        monthSet.add(tx.month);
        transactions[i] = tx;
    }

    const months = [...monthSet].sort();
    logger.info(
        `Loaded ${transactions.length} aggregated record(s) from ${totalSourceRows} active usage row(s) spanning ${months.length} month(s)`,
        {
            months,
            aggregatedCount: transactions.length,
            sourceRowCount: totalSourceRows,
        }
    );

    return transactions;
}
