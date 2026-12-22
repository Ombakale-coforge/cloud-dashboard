import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getJobToggleEnvVar,
  isScheduledJobEnabled,
  runChildWithCapture,
  startPipelineRunCapture,
  type PipelineStepSummary,
} from './logging/auditLogger.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
dotenv.config({ path: path.resolve(rootDir, '.env') });
const TSX_CLI = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function runScript(scriptPath: string, args: string[] = []): Promise<void> {
  const fullPath = path.join(rootDir, scriptPath);
  console.log(`\n▶ [Cron Job] Running: npx tsx ${scriptPath}${args.length ? ` ${args.join(' ')}` : ''}`);
  if (fs.existsSync(TSX_CLI)) {
    await runChildWithCapture(process.execPath, [TSX_CLI, fullPath, ...args], {
      cwd: rootDir,
      requireOutput: true,
    });
    return;
  }
  await runChildWithCapture('npx', ['tsx', fullPath, ...args], {
    cwd: rootDir,
    requireOutput: true,
  });
}

async function main() {
  if (!isScheduledJobEnabled('daily-cost-report-email')) {
    const envVar = getJobToggleEnvVar('daily-cost-report-email');
    console.log(`[Cron Job] Skipped: daily-cost-report-email is disabled via ${envVar}=false.`);
    process.exit(0);
  }

  const runCapture = startPipelineRunCapture('daily-cost-report-email', {
    command: 'src/cron_manager_report.ts',
  });
  const steps: PipelineStepSummary[] = [];
  let exitCode = 0;

  console.log('====================================================');
  console.log('🕒 Starting Scheduled Manager Cost Report Dispatch');
  console.log(`📅 Execution Time: ${new Date().toISOString()}`);
  console.log('====================================================');

  const execStep = async (
    id: string,
    label: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    const start = Date.now();
    try {
      const detail = await fn();
      steps.push({
        id,
        label,
        status: 'PASS',
        durationSec: ((Date.now() - start) / 1000).toFixed(1),
        ...(detail ? { detail } : {}),
      });
      return true;
    } catch (err: any) {
      const msg = err?.message || String(err);
      steps.push({
        id,
        label,
        status: 'FAIL',
        durationSec: ((Date.now() - start) / 1000).toFixed(1),
        detail: msg.split('\n')[0],
      });
      exitCode = 1;
      console.error(`❌ [Cron Job] Step "${label}" failed (continuing remaining steps): ${msg}`);
      return false;
    }
  };

  try {
    // 1. Generate AWS Report PDF
    console.log('\n[1/4] Generating AWS Executive PDF Report...');
    await execStep('pdf-aws', 'Generate AWS Executive PDF Report', () =>
      runScript('src/generate_manager_report_pdf.ts')
    );

    // 2. Generate GCP Report PDF
    console.log('\n[2/4] Generating GCP Executive PDF Report...');
    await execStep('pdf-gcp', 'Generate GCP Executive PDF Report', () =>
      runScript('src/generate_gcp_manager_report_pdf.ts')
    );

    // 3. Generate Azure Report PDF
    console.log('\n[3/4] Generating Azure Executive PDF Report...');
    await execStep('pdf-azure', 'Generate Azure Executive PDF Report', () =>
      runScript('src/generate_azure_manager_report_pdf.ts')
    );

    // 4. Dispatch Email with all available reports embedded & attached (AWS -> GCP -> Azure)
    console.log('\n[4/4] Sending email to managers with embedded & attached reports (AWS -> GCP -> Azure)...');
    await execStep('send-manager-email', 'Send Consolidated Manager Report Email', () =>
      runScript('src/send_manager_report_email.ts', ['--cached'])
    );

    console.log('\n====================================================');
    if (exitCode === 0) {
      console.log('✅ Scheduled Manager Report Email Dispatch Completed Successfully!');
    } else {
      console.warn('⚠️ Scheduled Manager Report Email Dispatch Finished With Step Failure(s).');
    }
    console.log('====================================================');
  } catch (err: any) {
    exitCode = 1;
    console.error('\n❌ Error during scheduled report execution:', err?.message || err);
  } finally {
    runCapture.finish({ exitCode, steps });
    process.exit(exitCode);
  }
}

main();
