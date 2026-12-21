import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isScheduledJobEnabled,
  JOB_ENABLE_ENV_VARS,
  pruneOldAuditFiles,
  readAuditWindow,
  recordEmailAudit,
  runChildWithCapture,
  startPipelineRunCapture,
  type EmailAuditRecord,
  type PipelineRunRecord,
} from './auditLogger.ts';
import {
  buildDailyLogDigest,
  EXPECTED_DAILY_JOBS,
  trimLogForAttachment,
} from '../send_daily_log_digest.ts';

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finops-audit-test-'));
  const prevAuditDir = process.env.AUDIT_LOG_DIR;
  const prevToggleEnv: Record<string, string | undefined> = {};
  for (const envKey of Object.values(JOB_ENABLE_ENV_VARS)) {
    prevToggleEnv[envKey] = process.env[envKey];
    delete process.env[envKey];
  }
  process.env.AUDIT_LOG_DIR = tmpDir;

  try {
    // 1. Test startPipelineRunCapture + runChildWithCapture
    const capture = startPipelineRunCapture('daily-data-refresh', {
      command: 'tsx src/seed_all.ts',
    });

    console.log('\x1b[32m[Parent] Starting pipeline capture test\x1b[0m');
    console.log('[Parent] Running child with --continue-on-error flag');
    console.warn('⚠️ [Parent] Sample warning message');

    await runChildWithCapture(process.execPath, [
      '-e',
      [
        'console.log("\\x1b[36m[Child] Step 1 complete\\x1b[0m");',
        'console.error("[Child] Simulated stderr error line");',
      ].join(' '),
    ]);

    const finishedRun = capture.finish({
      exitCode: 0,
      steps: [
        { id: 's1', label: 'Step 1', status: 'PASS', durationSec: '0.2' },
      ],
    });

    assert.ok(finishedRun, 'finish() should return PipelineRunRecord');
    assert.strictEqual(finishedRun.status, 'PASS');
    assert.strictEqual(finishedRun.warnCount, 1, `Expected warnCount === 1, got ${finishedRun.warnCount}`);
    assert.strictEqual(finishedRun.errorCount, 1, `Expected errorCount === 1 (--continue-on-error must not match), got ${finishedRun.errorCount}`);
    assert.ok(finishedRun.lineCount >= 5, `Expected lineCount >= 5, got ${finishedRun.lineCount}`);

    const rawLogFullPath = path.join(tmpDir, finishedRun.logFile);
    assert.ok(fs.existsSync(rawLogFullPath), 'Raw log file must exist');
    const rawLogText = fs.readFileSync(rawLogFullPath, 'utf8');
    assert.ok(!rawLogText.includes('\x1b['), 'ANSI escape sequences must be stripped');
    assert.ok(rawLogText.includes('[Parent] Starting pipeline capture test'), 'Parent stdout must be captured');
    assert.ok(rawLogText.includes('[Child] Step 1 complete'), 'Child stdout must be captured');
    assert.ok(rawLogText.includes('[Child] Simulated stderr error line'), 'Child stderr must be captured');

    // 2. Test recordEmailAudit + readAuditWindow
    const now = Date.now();
    const oldIso = new Date(now - 3 * 86_400_000).toISOString();
    const inWindowIso = new Date(now - 60_000).toISOString();

    recordEmailAudit({
      timestamp: oldIso,
      category: 'executive-report',
      source: 'test',
      to: ['old@example.com'],
      subject: 'Out of window email',
      transport: 'graph',
      status: 'sent',
    });

    recordEmailAudit({
      timestamp: inWindowIso,
      category: 'executive-report',
      source: 'send_manager_report_email',
      to: ['mgr@example.com'],
      subject: 'Executive Multi-Cloud Report',
      transport: 'graph',
      status: 'sent',
      attachments: ['AWS.pdf', 'GCP.pdf'],
    });

    recordEmailAudit({
      timestamp: inWindowIso,
      category: 'account-request',
      source: 'routes/requests',
      to: ['approver@example.com'],
      subject: 'AWS Account Provisioning Request',
      transport: 'graph',
      status: 'sent',
    });

    recordEmailAudit({
      timestamp: inWindowIso,
      category: 'ops-log-digest',
      source: 'send_daily_log_digest',
      to: ['ops@example.com'],
      subject: 'Previous digest',
      transport: 'graph',
      status: 'sent',
    });

    const windowData = readAuditWindow(now - 3_600_000, now + 60_000);
    assert.strictEqual(windowData.runs.length, 1, 'Window should contain 1 pipeline run');
    assert.strictEqual(windowData.emails.length, 3, 'Window should exclude 3-day-old email');

    // 3. Test buildDailyLogDigest classifications & attachment trimming
    const baseWindowStart = new Date(now - 24 * 3_600_000);
    const baseWindowEnd = new Date(now);
    const healthyRuns: PipelineRunRecord[] = EXPECTED_DAILY_JOBS.map((jobName, idx) => ({
      runId: `run-${idx}`,
      jobName,
      startedAt: inWindowIso,
      endedAt: inWindowIso,
      durationMs: 1200,
      status: 'PASS',
      exitCode: 0,
      logFile: finishedRun.logFile,
      logBytes: finishedRun.logBytes,
      lineCount: 10,
      errorCount: 0,
      warnCount: 0,
      errorHighlights: [],
    }));

    const healthyDigest = buildDailyLogDigest({
      runs: healthyRuns,
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: true,
    });
    assert.strictEqual(healthyDigest.healthStatus, 'ALL HEALTHY');
    assert.strictEqual(healthyDigest.summary.appEmailsTotal, 2, 'ops-log-digest must be excluded from app email counts');
    assert.strictEqual(healthyDigest.summary.appEmailsSent, 2);
    assert.strictEqual(healthyDigest.attachments.length, EXPECTED_DAILY_JOBS.length);

    const warnRuns = healthyRuns.map((r, idx) => (idx === 0 ? { ...r, warnCount: 2 } : r));
    const warnDigest = buildDailyLogDigest({
      runs: warnRuns,
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(warnDigest.healthStatus, 'WARNINGS');

    // Action required: (a) missing expected job
    const missingJobDigest = buildDailyLogDigest({
      runs: healthyRuns.slice(0, EXPECTED_DAILY_JOBS.length - 1),
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(missingJobDigest.healthStatus, 'ACTION REQUIRED');
    assert.strictEqual(missingJobDigest.summary.missingJobs.length, 1);

    // Action required: (b) failed pipeline run
    const failedRunDigest = buildDailyLogDigest({
      runs: healthyRuns.map((r, idx) => (idx === 1 ? { ...r, status: 'FAIL', exitCode: 1 } : r)),
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(failedRunDigest.healthStatus, 'ACTION REQUIRED');

    // Action required: (c) failed email
    const failedEmail: EmailAuditRecord = {
      id: 'mail-fail',
      timestamp: inWindowIso,
      category: 'budget-threshold',
      source: 'accountBudgetService',
      to: ['owner@example.com'],
      subject: 'Budget 100% alert',
      transport: 'preview',
      status: 'failed',
      error: 'SMTP timeout',
    };
    const failedEmailDigest = buildDailyLogDigest({
      runs: healthyRuns,
      emails: [...windowData.emails, failedEmail],
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(failedEmailDigest.healthStatus, 'ACTION REQUIRED');
    assert.strictEqual(failedEmailDigest.summary.appEmailsFailed, 1);

    // Action required: (d) skipped email due to missing credentials
    const skippedEmail: EmailAuditRecord = {
      id: 'mail-skip',
      timestamp: inWindowIso,
      category: 'account-request',
      source: 'routes/requests',
      to: ['approver@example.com'],
      subject: 'Account Request',
      transport: 'none',
      status: 'skipped',
      error: 'Azure credentials missing',
    };
    const skippedEmailDigest = buildDailyLogDigest({
      runs: healthyRuns,
      emails: [...windowData.emails, skippedEmail],
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(skippedEmailDigest.healthStatus, 'ACTION REQUIRED');
    assert.strictEqual(skippedEmailDigest.summary.appEmailsFailed, 1);

    // Oversized raw log trimming
    const bigLines = Array.from({ length: 2000 }, (_, i) => `LINE_${String(i).padStart(4, '0')}: sample billing pipeline log payload`).join('\n');
    const trimmed = trimLogForAttachment(bigLines, 8192, '/srv/logs/audit/raw/big.log');
    assert.strictEqual(trimmed.trimmed, true);
    assert.ok(Buffer.byteLength(trimmed.content, 'utf8') <= 8192, 'Trimmed log must fit within maxBytes');
    assert.ok(trimmed.content.includes('LINE_0000'), 'Trimmed log must preserve head');
    assert.ok(trimmed.content.includes('LOG TRIMMED TO FIT EMAIL ATTACHMENT LIMIT'), 'Trimmed log must include omission marker');
    assert.ok(trimmed.content.includes('LINE_1999'), 'Trimmed log must preserve tail');

    // 4. Test pruneOldAuditFiles(14)
    const oldFile = path.join(tmpDir, 'raw', 'expired-test.log');
    const recentFile = path.join(tmpDir, 'raw', 'recent-test.log');
    fs.writeFileSync(oldFile, 'old', 'utf8');
    fs.writeFileSync(recentFile, 'recent', 'utf8');
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000);
    fs.utimesSync(oldFile, twentyDaysAgo, twentyDaysAgo);

    const pruneRes = pruneOldAuditFiles(14);
    assert.ok(pruneRes.deletedCount >= 1, 'Expected expired file to be pruned');
    assert.strictEqual(fs.existsSync(oldFile), false, 'Expired file should be deleted');
    assert.strictEqual(fs.existsSync(recentFile), true, 'Recent file should be kept');

    // 5. Test isScheduledJobEnabled() + toggle-aware buildDailyLogDigest()
    assert.strictEqual(isScheduledJobEnabled('daily-cost-report-email', {}), true);
    assert.strictEqual(isScheduledJobEnabled('daily-data-refresh', {}), true);
    for (const val of ['true', '1', 'yes', 'on', '  TRUE  ']) {
      assert.strictEqual(
        isScheduledJobEnabled('daily-budget-emails', { ENABLE_BUDGET_THRESHOLD_EMAILS: val }),
        true,
        `Expected "${val}" to keep job enabled`
      );
    }
    for (const val of ['false', '0', 'no', 'off', '  False ']) {
      assert.strictEqual(
        isScheduledJobEnabled('daily-budget-emails', { ENABLE_BUDGET_THRESHOLD_EMAILS: val }),
        false,
        `Expected "${val}" to disable job`
      );
    }

    process.env.ENABLE_BUDGET_THRESHOLD_EMAILS = 'false';
    const runsWithoutDisabled = healthyRuns.filter((r) => r.jobName !== 'daily-budget-emails');
    const disabledOnlyDigest = buildDailyLogDigest({
      runs: runsWithoutDisabled,
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(disabledOnlyDigest.healthStatus, 'ALL HEALTHY');
    assert.deepStrictEqual(disabledOnlyDigest.summary.missingJobs, []);
    assert.deepStrictEqual(disabledOnlyDigest.summary.disabledJobs, ['daily-budget-emails']);
    assert.strictEqual(disabledOnlyDigest.summary.expectedJobsCount, EXPECTED_DAILY_JOBS.length - 1);
    assert.strictEqual(disabledOnlyDigest.summary.passedJobsCount, EXPECTED_DAILY_JOBS.length - 1);
    assert.ok(disabledOnlyDigest.html.includes('DISABLED'));
    assert.ok(disabledOnlyDigest.html.includes('ENABLE_BUDGET_THRESHOLD_EMAILS=false'));

    const disabledPlusMissingDigest = buildDailyLogDigest({
      runs: runsWithoutDisabled.filter((r) => r.jobName !== 'daily-cost-report-email'),
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(disabledPlusMissingDigest.healthStatus, 'ACTION REQUIRED');
    assert.deepStrictEqual(disabledPlusMissingDigest.summary.missingJobs, ['daily-cost-report-email']);
    assert.deepStrictEqual(disabledPlusMissingDigest.summary.disabledJobs, ['daily-budget-emails']);

    // 6. Test requireOutput guard on silent exit-0 child vs child with output
    await assert.rejects(
      () => runChildWithCapture(process.execPath, ['-e', ''], { requireOutput: true }),
      /exited 0 with no output/,
      'requireOutput must reject silent exit-0 child processes'
    );
    await runChildWithCapture(
      process.execPath,
      ['-e', 'console.log("ok")'],
      { requireOutput: true }
    );

    // 7. Test FATAL ERROR / OOM extraction ahead of trailing native stack frames
    await assert.rejects(
      () =>
        runChildWithCapture(process.execPath, [
          '-e',
          [
            'console.error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");',
            'console.error("1: 00007FF78A3690C6 node::SetAbortHandler+54");',
            'console.error("2: 00007FF78A369604 node::OnFatalError+1284");',
            'console.error("8: 00007FF788969277 v8::CodeEvent::GetFunctionName+131959");',
            'console.error("9: 000001D771AB75FA");',
            'process.exit(134);',
          ].join(' '),
        ]),
      /FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory/,
      'Non-zero stderr extraction must prioritize FATAL ERROR / OOM line over native stack frames'
    );

    // 8. Test priority-preserving errorHighlights under noisy stderr + AUDIT_CAPTURED_BY_PARENT propagation
    let capturedEnvInChild = '';
    const prevParentFlag = process.env.AUDIT_CAPTURED_BY_PARENT;
    delete process.env.AUDIT_CAPTURED_BY_PARENT;
    const noisyCapture = startPipelineRunCapture('daily-data-refresh', {
      command: 'tsx src/seed_all.ts',
    });
    try {
      await runChildWithCapture(process.execPath, [
        '-e',
        [
          'for (let i = 1; i <= 20; i++) console.error(`[Azure Budget Sync] Wrong Tenant (401) #${i}`);',
          'console.error("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");',
          'console.error("❌ [azure-cost-report] Failed: heap out of memory");',
          'console.log("PARENT_FLAG=" + (process.env.AUDIT_CAPTURED_BY_PARENT || ""));',
        ].join(' '),
      ]);
      const noisyRun = noisyCapture.finish({ exitCode: 1 });
      assert.ok(noisyRun, 'noisyCapture.finish() should return a record');
      assert.ok(
        noisyRun.errorHighlights.some((h) => h.includes('FATAL ERROR: Reached heap limit')),
        'Late FATAL ERROR must be preserved in errorHighlights after 20 noisy stderr lines'
      );
      assert.ok(
        noisyRun.errorHighlights.some((h) => h.includes('❌ [azure-cost-report] Failed')),
        'Late ❌ failure line must be preserved in errorHighlights after 20 noisy stderr lines'
      );
      assert.ok(
        fs.readFileSync(path.join(tmpDir, noisyRun.logFile), 'utf8').includes('PARENT_FLAG=1'),
        'AUDIT_CAPTURED_BY_PARENT=1 must be injected while a parent capture is active'
      );

      const outsideFlagCheck = spawnSync(
        process.execPath,
        ['-e', 'console.log(process.env.AUDIT_CAPTURED_BY_PARENT || "UNSET")'],
        { encoding: 'utf8' }
      );
      capturedEnvInChild = (outsideFlagCheck.stdout || '').trim();
      assert.strictEqual(
        capturedEnvInChild,
        'UNSET',
        'AUDIT_CAPTURED_BY_PARENT must remain unset outside active captures'
      );
    } finally {
      noisyCapture.finish({ exitCode: 1 });
      if (prevParentFlag === undefined) {
        delete process.env.AUDIT_CAPTURED_BY_PARENT;
      } else {
        process.env.AUDIT_CAPTURED_BY_PARENT = prevParentFlag;
      }
    }

    // 9. Test dead-PID *.started.json crash-marker recovery via readAuditWindow()
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.ok(deadChild.pid, 'Expected spawned helper process to return a PID');
    const crashRunId = '2026-12-21_azure-cost-report_crash-test';
    const crashRelLog = path.join('raw', `${crashRunId}.log`);
    const crashStartedAt = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      path.join(tmpDir, crashRelLog),
      'Starting Azure Cost Report Pipeline\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'raw', `${crashRunId}.started.json`),
      JSON.stringify({
        runId: crashRunId,
        jobName: 'azure-cost-report',
        command: 'src/azure_cost_report/index.ts',
        startedAt: crashStartedAt,
        pid: deadChild.pid,
        logFile: crashRelLog,
      }),
      'utf8'
    );

    const recoveredWindow = readAuditWindow(Date.now() - 3_600_000, Date.now() + 60_000);
    const recoveredRun = recoveredWindow.runs.find((r) => r.runId === crashRunId);
    assert.ok(recoveredRun, 'readAuditWindow() must recover dead-PID started.json marker');
    assert.strictEqual(recoveredRun.status, 'FAIL');
    assert.strictEqual(recoveredRun.exitCode, -1);
    assert.ok(
      recoveredRun.errorHighlights.some((h) => h.includes('FATAL ERROR: Reached heap limit')),
      'Recovered crash record must extract FATAL ERROR highlight from raw log'
    );
    assert.ok(
      recoveredRun.summaryNote?.includes('OOM crash'),
      'Recovered crash record summaryNote must describe unexpected termination/OOM crash'
    );

    const crashedDigest = buildDailyLogDigest({
      runs: [...healthyRuns, recoveredRun],
      emails: windowData.emails,
      windowStart: baseWindowStart,
      windowEnd: baseWindowEnd,
      auditDir: tmpDir,
      attachLogs: false,
    });
    assert.strictEqual(
      crashedDigest.healthStatus,
      'ACTION REQUIRED',
      'Digest must classify a recovered crashed standalone run as ACTION REQUIRED'
    );

    console.log('✓ All logging & email audit self-check assertions passed.');
  } finally {
    if (prevAuditDir === undefined) {
      delete process.env.AUDIT_LOG_DIR;
    } else {
      process.env.AUDIT_LOG_DIR = prevAuditDir;
    }
    for (const [envKey, val] of Object.entries(prevToggleEnv)) {
      if (val === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = val;
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ Logging self-check failed:', err);
  process.exit(1);
});
