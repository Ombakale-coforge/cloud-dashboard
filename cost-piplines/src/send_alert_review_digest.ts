/**
 * Daily FinOps Alert Review Digest Compiler & Dispatcher
 *
 * Compiles all threshold and Azure daily burst alerts staged in `dbo.alert_review_queue`
 * for the target date into a single PDF (containing the intended recipient matrix and
 * verbatim email bodies), and emails it to the review account (`ALERT_REVIEW_EMAIL`).
 *
 * Usage:
 *   tsx src/send_alert_review_digest.ts                     # Compile & email today's staged alerts (or All Clear)
 *   tsx src/send_alert_review_digest.ts --dry-run           # Generate HTML/PDF & email preview without sending
 *   tsx src/send_alert_review_digest.ts --date=2026-12-08   # Override run date (YYYY-MM-DD)
 *   tsx src/send_alert_review_digest.ts --to=rev@co.com     # Override ALERT_REVIEW_EMAIL
 *   tsx src/send_alert_review_digest.ts --html-only         # Skip headless browser PDF rendering
 *   tsx src/send_alert_review_digest.ts --include-sent      # Re-compile alerts already marked digest_sent=1
 *   tsx src/send_alert_review_digest.ts --run-evaluators    # Run budget + burst evaluators first (review mode only)
 */

import { prisma } from './server/db.ts';
import {
  compileAndSendAlertReviewDigest,
  getAlertDeliveryMode,
  getLocalDateKey,
} from './server/services/alertReviewService.ts';
import { evaluateAndNotifyAllAccountBudgets } from './server/services/accountBudgetService.ts';
import { evaluateAndNotifyAzureDailyBursts } from './server/services/azureDailyBurstService.ts';
import {
  getJobToggleEnvVar,
  isScheduledJobEnabled,
  startPipelineRunCapture,
  type PipelineRunCapture,
} from './logging/auditLogger.ts';

function readFlagValue(args: string[], prefix: string): string | undefined {
  const inline = args.find((a) => a.startsWith(`${prefix}=`));
  if (inline) return inline.slice(prefix.length + 1).trim();
  const idx = args.indexOf(prefix);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1].trim() : undefined;
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  const date = readFlagValue(args, '--date');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid --date "${date}". Expected YYYY-MM-DD format.`);
  }

  return {
    date: date || getLocalDateKey(),
    to: readFlagValue(args, '--to'),
    dryRun: args.includes('--dry-run') || args.includes('--preview'),
    htmlOnly: args.includes('--html-only'),
    includeSent: args.includes('--include-sent'),
    runEvaluators: args.includes('--run-evaluators'),
  };
}

async function main() {
  let runCapture: PipelineRunCapture | null = null;
  let exitCode = 0;
  let dryRun = false;
  let summaryNote: string | undefined;

  try {
    const opts = parseCliArgs();
    dryRun = opts.dryRun;
    const enabled = isScheduledJobEnabled('daily-alert-review-digest');
    const toggleEnv = getJobToggleEnvVar('daily-alert-review-digest');

    if (!enabled && !dryRun) {
      console.log(`[AlertReviewDigest] Skipped: daily-alert-review-digest is disabled via ${toggleEnv}=false.`);
      return;
    }
    if (!enabled && dryRun) {
      console.log(`[AlertReviewDigest] Note: ${toggleEnv}=false in .env (running preview because --dry-run was requested).`);
    }

    runCapture = startPipelineRunCapture('daily-alert-review-digest', {
      command: `src/send_alert_review_digest.ts ${process.argv.slice(2).join(' ')}`.trim(),
    });

    const mode = getAlertDeliveryMode();

    console.log(
      `[AlertReviewDigest] Started (${new Date().toISOString()}) | date=${opts.date} | ` +
        `deliveryMode=${mode} | dryRun=${opts.dryRun} | htmlOnly=${opts.htmlOnly} | ` +
        `includeSent=${opts.includeSent} | runEvaluators=${opts.runEvaluators}`
    );

    if (opts.runEvaluators) {
      if (mode === 'live') {
        throw new Error(
          'Refusing --run-evaluators while ALERT_DELIVERY_MODE=live to prevent unintended live end-user emails.'
        );
      }
      if (opts.dryRun) {
        throw new Error(
          'Refusing --run-evaluators combined with --dry-run (run evaluators separately or omit --dry-run to stage into review queue).'
        );
      }

      if (isScheduledJobEnabled('daily-budget-emails')) {
        console.log('[AlertReviewDigest] Running budget threshold evaluator (review mode)...');
        const budgetRes = await evaluateAndNotifyAllAccountBudgets();
        console.log(
          `[AlertReviewDigest] Budgets: evaluated=${budgetRes.evaluatedCount}, breached=${budgetRes.breachedCount}, ` +
            `triggered=${budgetRes.triggeredCount}, staged=${budgetRes.stagedCount}, failed=${budgetRes.failedCount}`
        );
      } else {
        console.log('[AlertReviewDigest] Skipping budget evaluator (disabled via ENABLE_BUDGET_THRESHOLD_EMAILS=false).');
      }

      if (isScheduledJobEnabled('azure-daily-cost-burst-alerts')) {
        console.log('[AlertReviewDigest] Running Azure daily burst evaluator (review mode)...');
        const burstRes = await evaluateAndNotifyAzureDailyBursts();
        console.log(
          `[AlertReviewDigest] Bursts: evaluated=${burstRes.subscriptionsEvaluated}, detected=${burstRes.burstsDetected}, ` +
            `staged=${burstRes.stagedCount}, skippedAlreadySent=${burstRes.skippedAlreadySent}, failed=${burstRes.failedCount}`
        );
      } else {
        console.log('[AlertReviewDigest] Skipping Azure burst evaluator (disabled via ENABLE_AZURE_BURST_ALERTS=false).');
      }
    }

    const result = await compileAndSendAlertReviewDigest({
      date: opts.date,
      to: opts.to,
      dryRun: opts.dryRun,
      htmlOnly: opts.htmlOnly,
      includeSent: opts.includeSent,
    });

    console.log(
      `[AlertReviewDigest] Summary: runDate=${result.runDate} | totalAlerts=${result.totalAlerts} ` +
        `(threshold=${result.thresholdCount}, burst=${result.burstCount}) | ` +
        `pdfPath=${result.pdfPath || 'none'} | recipients=${result.recipients.join(', ') || 'NONE'} | ` +
        `transport=${result.transport} | sent=${result.sent}` +
        (result.previewPath ? ` | preview=${result.previewPath}` : '') +
        (result.pdfError ? ` | pdfError=${result.pdfError}` : '') +
        (result.error ? ` | error=${result.error}` : '')
    );

    summaryNote =
      `runDate=${result.runDate}, total=${result.totalAlerts} ` +
      `(threshold=${result.thresholdCount}, burst=${result.burstCount}), ` +
      `transport=${result.transport}, sent=${result.sent}`;

    if (!opts.dryRun && !result.sent) {
      exitCode = 1;
    }
  } catch (err: any) {
    console.error('[AlertReviewDigest] Fatal error:', err?.message || err);
    exitCode = 1;
  } finally {
    runCapture?.finish({ exitCode, dryRun, summaryNote });
    if (typeof prisma?.$disconnect === 'function') {
      await prisma.$disconnect().catch(() => {});
    }
    process.exit(exitCode);
  }
}

main();
