import { useState, useEffect, useCallback } from "react";

export interface AwsAccountFreshness {
  configId: string;
  name: string;
  lastUpdatedAt: string | null;
  currentMonth: string | null;
}

export interface DataFreshnessResponse {
  aws: {
    lastUpdatedAt: string | null;
    schedule: string;
    accounts: Record<string, AwsAccountFreshness>;
  };
  azure: {
    lastUpdatedAt: string | null;
    costReportAt: string | null;
    ingestionAt: string | null;
    budgetsSyncedAt: string | null;
    schedule: string;
  };
  gcp: {
    mode: "live" | "demo";
    latestUsageAt: string | null;
    latestExportAt: string | null;
    queriedAt: string;
    schedule: string;
  };
  manualBudgets?: {
    lastUpdatedAt: string | null;
  };
  checkedAt: string;
}

let cachedFreshness: { data: DataFreshnessResponse; fetchedAt: number } | null = null;
const CLIENT_CACHE_MS = 60_000;

export function formatFreshnessShort(iso?: string | null): string {
  if (!iso) return "Unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return d.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

export function formatFreshnessFull(iso?: string | null): string {
  if (!iso) return "Unavailable";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unavailable";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function formatRelativeAge(iso?: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function useDataFreshness() {
  const [freshness, setFreshness] = useState<DataFreshnessResponse | null>(
    () => (cachedFreshness && Date.now() - cachedFreshness.fetchedAt < CLIENT_CACHE_MS ? cachedFreshness.data : null)
  );
  const [loading, setLoading] = useState(!freshness);

  const load = useCallback((force = false) => {
    if (!force && cachedFreshness && Date.now() - cachedFreshness.fetchedAt < CLIENT_CACHE_MS) {
      setFreshness(cachedFreshness.data);
      setLoading(false);
      return;
    }
    setLoading(true);
    fetch(`/api/data-freshness${force ? "?refresh=true" : ""}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: DataFreshnessResponse | null) => {
        if (json) {
          cachedFreshness = { data: json, fetchedAt: Date.now() };
          setFreshness(json);
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  return { freshness, loading, refresh: () => load(true) };
}
