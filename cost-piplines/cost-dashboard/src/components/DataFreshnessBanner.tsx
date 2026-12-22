import { Clock, RefreshCw, Radio } from "lucide-react";
import {
  useDataFreshness,
  formatFreshnessShort,
  formatFreshnessFull,
} from "@/lib/useDataFreshness";

export interface DataFreshnessBannerProps {
  provider: "all" | "aws" | "azure" | "gcp" | "aws-azure";
  selectedAwsAccount?: string;
  className?: string;
}

export function DataFreshnessBanner({
  provider,
  selectedAwsAccount,
  className = "",
}: DataFreshnessBannerProps) {
  const { freshness, loading, refresh } = useDataFreshness();

  const awsAcc = selectedAwsAccount
    ? freshness?.aws?.accounts?.[selectedAwsAccount]
    : undefined;
  const awsTs = awsAcc?.lastUpdatedAt || freshness?.aws?.lastUpdatedAt;

  const az = freshness?.azure;
  const azTs = az?.lastUpdatedAt;
  const azBudgetsTs = az?.budgetsSyncedAt;

  const gcp = freshness?.gcp;
  const gcpIsLive = gcp?.mode !== "demo";
  const gcpDataTs = gcp?.latestExportAt || gcp?.latestUsageAt;

  const awsTooltip = [
    `AWS (${awsAcc?.name || "All Accounts"})`,
    `Schedule: ${freshness?.aws?.schedule || "Daily (Midnight)"}`,
    `Last updated: ${formatFreshnessFull(awsTs)}`,
    ...Object.values(freshness?.aws?.accounts || {}).map(
      (a) => `• ${a.name}: ${formatFreshnessFull(a.lastUpdatedAt)}`
    ),
  ].join("\n");

  const azureTooltip = [
    `Azure · Schedule: ${az?.schedule || "Daily (Midnight)"}`,
    `Cost report: ${formatFreshnessFull(az?.costReportAt)}`,
    `FOCUS ingestion: ${formatFreshnessFull(az?.ingestionAt)}`,
    `Budgets sync: ${formatFreshnessFull(az?.budgetsSyncedAt)}`,
  ].join("\n");

  const gcpTooltip = [
    `GCP · ${gcp?.schedule || "Live (Real-time BigQuery)"}`,
    `Latest billing export: ${formatFreshnessFull(gcp?.latestExportAt)}`,
    `Latest usage record: ${formatFreshnessFull(gcp?.latestUsageAt)}`,
    `Checked at: ${formatFreshnessFull(gcp?.queriedAt)}`,
  ].join("\n");

  if (provider === "all" || provider === "aws-azure") {
    return (
      <div
        className={`rounded-xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5 shadow-2xs flex flex-wrap items-center justify-between gap-3 ${className}`}
      >
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 font-bold text-slate-700 dark:text-slate-200 uppercase tracking-wider text-[10px] pr-1 border-r border-slate-200 dark:border-slate-700">
            <Clock className="w-3.5 h-3.5 text-indigo-500" />
            Data Freshness
          </span>

          {/* AWS Pill */}
          <div
            title={awsTooltip}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200/90 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 px-2.5 py-1 text-[11px]"
          >
            <span className="font-bold text-amber-700 dark:text-amber-300">AWS</span>
            <span className="text-slate-600 dark:text-slate-300 font-medium font-mono text-[10.5px]">
              {awsTs
                ? formatFreshnessShort(awsTs)
                : loading
                ? "Checking..."
                : "Timestamp unavailable"}
            </span>
          </div>

          {/* Azure Pill */}
          <div
            title={azureTooltip}
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200/90 dark:border-sky-800/70 bg-sky-50/80 dark:bg-sky-950/30 px-2.5 py-1 text-[11px]"
          >
            <span className="font-bold text-sky-700 dark:text-sky-300">Azure</span>
            <span className="text-slate-600 dark:text-slate-300 font-medium font-mono text-[10.5px]">
              {azTs
                ? `Cost: ${formatFreshnessShort(azTs)}`
                : loading
                ? "Checking..."
                : "Timestamp unavailable"}
            </span>
            {azBudgetsTs && (
              <span className="hidden md:inline font-mono text-[10px] text-sky-700/80 dark:text-sky-400/80">
                · Budgets: {formatFreshnessShort(azBudgetsTs)}
              </span>
            )}
          </div>

          {/* GCP Pill (Multi-cloud only) */}
          {provider === "all" && (
            <div
              title={gcpTooltip}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200/90 dark:border-emerald-800/70 bg-emerald-50/80 dark:bg-emerald-950/30 px-2.5 py-1 text-[11px]"
            >
              <span className="relative flex h-2 w-2 shrink-0">
                {gcpIsLive && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                )}
                <span
                  className={`relative inline-flex rounded-full h-2 w-2 ${
                    gcpIsLive ? "bg-emerald-500" : "bg-amber-400"
                  }`}
                />
              </span>
              <span className="font-bold text-emerald-700 dark:text-emerald-300">GCP</span>
              <span className="text-slate-700 dark:text-slate-200 font-medium font-mono text-[10.5px]">
                {gcpIsLive
                  ? gcpDataTs
                    ? `Live · ${formatFreshnessShort(gcpDataTs)}`
                    : "Live BigQuery (real-time)"
                  : "Demo dataset"}
              </span>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          title="Re-check latest data timestamps"
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh</span>
        </button>
      </div>
    );
  }

  // Single-provider prominent banner
  if (provider === "aws") {
    return (
      <div
        title={awsTooltip}
        className={`rounded-xl border border-amber-200/90 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/25 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${className}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span className="font-bold text-amber-800 dark:text-amber-300">
            AWS Billing Data{awsAcc?.name ? ` (${awsAcc.name})` : ""}
          </span>
          <span className="text-slate-700 dark:text-slate-200 font-medium">
            {awsTs ? (
              <>
                Last updated: <span className="font-mono font-semibold">{formatFreshnessShort(awsTs)}</span>
              </>
            ) : loading ? (
              "Checking last update..."
            ) : (
              "Last updated: unavailable (DB offline)"
            )}
          </span>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-lg border border-amber-200 dark:border-amber-800 bg-white/80 dark:bg-slate-900/60 hover:bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh</span>
        </button>
      </div>
    );
  }

  if (provider === "azure") {
    return (
      <div
        title={azureTooltip}
        className={`rounded-xl border border-sky-200/90 dark:border-sky-800/70 bg-sky-50/70 dark:bg-sky-950/25 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${className}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Clock className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <span className="font-bold text-sky-800 dark:text-sky-300">Azure Cost Data</span>
          <span className="text-slate-700 dark:text-slate-200 font-medium">
            {azTs ? (
              <>
                Cost updated: <span className="font-mono font-semibold">{formatFreshnessShort(azTs)}</span>
              </>
            ) : loading ? (
              "Checking last update..."
            ) : (
              "Cost updated: unavailable (DB offline)"
            )}
          </span>
          {azBudgetsTs && (
            <span className="text-slate-600 dark:text-slate-300">
              · Budgets synced: <span className="font-mono font-semibold">{formatFreshnessShort(azBudgetsTs)}</span>
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-lg border border-sky-200 dark:border-sky-800 bg-white/80 dark:bg-slate-900/60 hover:bg-white px-2.5 py-1 text-[11px] font-semibold text-sky-800 dark:text-sky-300 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh</span>
        </button>
      </div>
    );
  }

  // GCP live banner
  return (
    <div
      title={gcpTooltip}
      className={`rounded-xl border border-emerald-200/90 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/25 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${className}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Radio className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
        <span className="font-bold text-emerald-800 dark:text-emerald-300">
          {gcpIsLive ? "GCP Live BigQuery" : "GCP Demo Dataset"}
        </span>
        <span className="text-slate-700 dark:text-slate-200 font-medium">
          {gcpIsLive ? (
            gcpDataTs ? (
              <>
                Queried live · Latest data: <span className="font-mono font-semibold">{formatFreshnessShort(gcpDataTs)}</span>
              </>
            ) : loading ? (
              "Checking BigQuery freshness..."
            ) : (
              "Queried live on page load (not a midnight batch)"
            )
          ) : (
            "Showing demo data (BigQuery not configured)"
          )}
        </span>
        <span className="rounded-full bg-white/80 dark:bg-slate-900/60 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
          Real-time BigQuery
        </span>
      </div>
      <button
        type="button"
        onClick={refresh}
        disabled={loading}
        className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-white/80 dark:bg-slate-900/60 hover:bg-white px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 transition-colors cursor-pointer disabled:opacity-50"
      >
        <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
        <span>Refresh</span>
      </button>
    </div>
  );
}
