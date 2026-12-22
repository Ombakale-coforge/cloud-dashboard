/**
 * Azure Cost Reporting Pipeline — Modular Orchestrator
 *
 * Reads active usage data directly from SQL Server (`azure_usage_records`),
 * computes 17 FinOps analytical reports, and writes all reports and run
 * tracking metadata directly into SQL Server via Prisma.
 */

import {
    validateEnvironment,
    ANOMALY_THRESHOLD_PERCENT,
    ANOMALY_ROLLING_MONTHS,
    logger,
} from './config.ts';
import { getPrismaClient, disconnectDb } from './db.ts';
import { loadActiveUsageRecords } from './data-loader.ts';
import { calculateReports } from './analytics.ts';
import {
    createReportRun,
    saveReportData,
    completeReportRun,
    failReportRun,
    failStaleReportRuns,
} from './report-service.ts';
import { startPipelineRunCapture } from '../logging/auditLogger.ts';
import { ReportRunSummary } from './types.ts';

export async function runAzureCostReportPipeline(): Promise<ReportRunSummary> {
    const startedAt = Date.now();
    const runStamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

    logger.info('========================================================');
    logger.info(`Starting Azure Cost Report Pipeline [${runStamp}]`);
    logger.info('========================================================');

    validateEnvironment();

    const prisma = getPrismaClient();
    let reportRunId: number | null = null;

    try {
        try {
            const staleIds = await failStaleReportRuns(prisma);
            if (staleIds.length > 0) {
                logger.warn(
                    `Marked ${staleIds.length} stale started report run(s) as failed: ${staleIds.join(', ')}`,
                    { staleRunIds: staleIds }
                );
            }
        } catch (staleErr) {
            logger.warn('Failed to clean up stale started report runs', {
                message: staleErr instanceof Error ? staleErr.message : String(staleErr),
            });
        }

        // Step 1: Create tracking entry in azure_report_runs
        reportRunId = await createReportRun(runStamp, prisma);
        logger.info(`Created report run #${reportRunId} with runStamp ${runStamp}`);

        // Step 2: Load deduplicated active usage records from SQL Server
        const transactions = await loadActiveUsageRecords(prisma);

        if (!transactions.length) {
            logger.warn('No active usage records found to generate reports from.');
            const durationMs = Date.now() - startedAt;
            await completeReportRun(
                reportRunId,
                { durationMs, rowCount: 0, months: [] },
                prisma
            );
            return {
                runId: reportRunId,
                runStamp,
                transactionCount: 0,
                months: [],
                durationMs,
                reportsSummary: {},
            };
        }

        const months = [...new Set(transactions.map((t) => t.month))].sort();

        // Step 3: Compute all 17 reports
        logger.info('Calculating 17 FinOps reports in memory...');
        const reports = calculateReports(transactions, {
            anomalyThresholdPercent: ANOMALY_THRESHOLD_PERCENT,
            anomalyRollingMonths: ANOMALY_ROLLING_MONTHS,
        });

        // Step 4: Batch-insert reports into SQL Server tables
        logger.info('Persisting reports to SQL Server (azure_report_* tables)...');
        const reportsSummary = await saveReportData(reportRunId, reports, prisma);

        // Step 5: Mark run as complete
        const durationMs = Date.now() - startedAt;
        await completeReportRun(
            reportRunId,
            {
                durationMs,
                rowCount: transactions.length,
                months,
            },
            prisma
        );

        logger.info('========================================================');
        logger.info(`Azure Cost Report Pipeline completed in ${durationMs}ms`, {
            reportRunId,
            runStamp,
            transactionCount: transactions.length,
            monthsCovered: months,
            reportsSummary,
        });
        logger.info('========================================================');

        return {
            runId: reportRunId,
            runStamp,
            transactionCount: transactions.length,
            months,
            durationMs,
            reportsSummary,
        };
    } catch (error) {
        logger.error('Report pipeline execution failed', {
            reportRunId,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
        });

        if (reportRunId !== null) {
            try {
                await failReportRun(reportRunId, error, prisma);
            } catch (failErr) {
                logger.error('Failed to record run failure in DB', {
                    reportRunId,
                    message: failErr instanceof Error ? failErr.message : String(failErr),
                });
            }
        }
        throw error;
    } finally {
        await disconnectDb();
    }
}

// Auto-run if executed as a script
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('azure_cost_report/index.ts')) {
    const runCapture = startPipelineRunCapture('azure-cost-report', {
        command: 'src/azure_cost_report/index.ts',
        enabled: process.env.AUDIT_CAPTURED_BY_PARENT !== '1',
    });
    let exitCode = 0;
    let summaryNote: string | undefined;

    runAzureCostReportPipeline()
        .then((summary) => {
            summaryNote = `Run #${summary.runId}: ${summary.transactionCount} aggregated rows across ${summary.months.length} month(s)`;
        })
        .catch((err) => {
            exitCode = 1;
            const msg = err instanceof Error ? err.message : String(err);
            summaryNote = `Failed: ${msg.split('\n')[0]}`;
            console.error('Fatal error in Azure Cost Report Pipeline:', err);
        })
        .finally(() => {
            runCapture.finish({ exitCode, summaryNote });
            if (exitCode !== 0) {
                process.exit(exitCode);
            }
        });
}
