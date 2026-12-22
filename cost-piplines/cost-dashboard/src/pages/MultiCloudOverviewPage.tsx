import { useState, useEffect, useMemo, useRef } from "react";
import { useNavigate, Link } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { AdminRequestsModal } from "@/components/AdminRequestsModal";
import { ManualBudgetAlertsSection } from "@/components/ManualBudgetAlertsSection";
import { DataFreshnessBanner } from "@/components/DataFreshnessBanner";
import { useAccountRequests } from "@/lib/useAccountRequests";
import { useAuth } from "@/lib/auth";
import { useCsv } from "@/lib/useCsv";
import {
  useDataFreshness,
  formatFreshnessShort,
  formatFreshnessFull,
} from "@/lib/useDataFreshness";
import { formatAzureUsd, azureInrToUsd } from "@/lib/azureCurrency";
import type { AccountOption } from "@/components/Navbar";
import type {
  MonthTotal,
  AzureMonthlyTotal,
  GovernanceSummary,
  UnbudgetedAccountRow,
  BudgetOverviewRow,
} from "@/lib/types";
import {
  Cloud,
  ArrowRight,
  ArrowUpRight,
  Layers,
  LogOut,
  Plus,
  Inbox,
  Shield,
  Building2,
  TrendingUp,
  Wallet,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Lock,
  ChevronLeft,
  ChevronRight,
  UserPlus,
  Sparkles,
  Clock,
} from "lucide-react";

interface AzureGovernanceSummary {
  totalAccounts?: number;
  budgetedAccounts?: number;
  unbudgetedAccounts?: number;
  permissionDeniedAccounts?: number;
  totalBudgetedSpend?: number;
  activeSpend?: number;
}

interface AzureBudgetRow {
  "Linked Account": string;
  "Account ID": string;
  "Budget Name": string;
  "Budget Limit": number;
  "Actual Spend": number;
  "% Utilized": number;
  Status: string;
  "Permission Error"?: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  wbsCode?: string | null;
}

const DEFAULT_AWS_ACCOUNTS: AccountOption[] = [
  {
    id: "account-1",
    name: "AWS-Encora (5076-7238-5186)",
    accountId: "5076-7238-5186",
    accountName: "AWS-Encora",
    path: "/data",
  },
  {
    id: "account-2",
    name: "AWS-Coforge (5131-6780-3309)",
    accountId: "5131-6780-3309",
    accountName: "AWS-Coforge",
    path: "/data/accounts/account-2",
  },
];

const formatAwsAccount = (acc: AccountOption): AccountOption => {
  const rawName = (acc.name || "")
    .replace(/\s*\(Primary\)/gi, "")
    .replace(/\s*\(Secondary\)/gi, "")
    .trim();
  let accountName = acc.accountName
    ? acc.accountName
        .replace(/\s*\(Primary\)/gi, "")
        .replace(/\s*\(Secondary\)/gi, "")
        .trim()
    : "";
  let accountId = acc.accountId || "";

  const match = rawName.match(/\(([^)]+)\)/);
  if (match) {
    accountId = match[1];
    accountName = rawName.replace(/\s*\([^)]+\)/, "").trim();
  } else if (!accountName) {
    accountName = rawName;
  }

  const cleanId = (accountId || acc.id || "").replace(/[^0-9]/g, "");
  if (cleanId === "513167803309" || acc.id === "account-2") {
    accountName = "AWS-Coforge";
  } else if (cleanId === "507672385186" || acc.id === "account-1") {
    accountName = "AWS-Encora";
  }

  return {
    ...acc,
    name: accountId && accountName ? `${accountName} (${accountId})` : (accountName || rawName),
    accountName: accountName || rawName,
    accountId: accountId || acc.id,
  };
};

/** Clean SVG Donut Gauge for Budget Coverage */
function CoverageGauge({
  percentage,
  colorClass,
  size = 68,
}: {
  percentage: number;
  colorClass: string;
  size?: number;
}) {
  const clamped = Math.max(0, Math.min(100, percentage || 0));
  const strokeWidth = 7;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <div className="relative flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg className="w-full h-full -rotate-90" viewBox={`0 0 ${size} ${size}`}>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="transparent"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-slate-100 dark:text-slate-800"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="transparent"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className={`${colorClass} transition-all duration-700 ease-out`}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-xs font-extrabold text-slate-900 dark:text-white leading-none">
          {Math.round(clamped)}%
        </span>
      </div>
    </div>
  );
}

interface SpendItem {
  name: string;
  id?: string;
  budgetName?: string;
  spend: number;
  budgetLimit?: number | null;
  href?: string;
}

interface ExceededItem {
  provider?: "aws" | "azure" | "gcp";
  owner?: { name?: string | null; email?: string | null; wbs?: string | null };
  name: string;
  id?: string;
  spend: number;
  budgetLimit?: number | null;
  utilizationPct: number;
  href?: string;
}

function TopSpendTable({
  title,
  items,
  currency = "$",
  page,
  onPageChange,
  emptyText = "No spending accounts found",
}: {
  title: string;
  items: SpendItem[];
  currency?: string;
  page: number;
  onPageChange: (p: number) => void;
  emptyText?: string;
}) {
  const ITEMS_PER_PAGE = 5;
  const totalPages = Math.max(1, Math.ceil(items.length / ITEMS_PER_PAGE));
  const paginated = items.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE);

  return (
    <div className="flex flex-col min-h-0 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-800/20 p-3.5 overflow-hidden">
      <div className="shrink-0 flex items-center justify-between mb-2 gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <TrendingUp className="h-4 w-4 text-blue-500 shrink-0" />
          <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
            {title}
          </span>
        </div>
        <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 shrink-0">
          Top {items.length}
        </span>
      </div>

      <div className="flex-1 min-h-0 flex flex-col justify-start divide-y divide-slate-200/60 dark:divide-slate-800 overflow-hidden">
        {paginated.length > 0 ? (
          paginated.map((acc, i) => (
            <div key={i} className="py-1.5 flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                {acc.href ? (
                  <Link
                    to={acc.href}
                    className="text-xs font-semibold text-slate-800 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline transition-colors truncate leading-tight inline-flex items-center gap-1 group/link cursor-pointer max-w-full"
                    title={`View ${acc.name} details`}
                  >
                    <span className="truncate">{acc.name}</span>
                    <ArrowUpRight className="w-3 h-3 opacity-0 group-hover/link:opacity-100 transition-opacity shrink-0 text-indigo-500" />
                  </Link>
                ) : (
                  <div
                    className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate leading-tight"
                    title={acc.name}
                  >
                    {acc.name}
                  </div>
                )}
                {acc.id ? (
                  acc.href ? (
                    <Link
                      to={acc.href}
                      className="text-[10px] text-slate-400 hover:text-indigo-500 font-mono leading-tight mt-0.5 truncate block transition-colors"
                      title={`Account ID: ${acc.id}`}
                    >
                      {acc.id}
                    </Link>
                  ) : (
                    <div className="text-[10px] text-slate-400 font-mono leading-tight mt-0.5 truncate">
                      {acc.id}
                    </div>
                  )
                ) : (
                  <div className="text-[10px] text-slate-400 font-mono leading-tight mt-0.5 truncate">
                    {acc.budgetName || "—"}
                  </div>
                )}
              </div>
              <div className="text-right shrink-0">
                <div className="text-xs font-bold text-slate-900 dark:text-white leading-tight">
                  {currency}{Number(acc.spend || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5">
                  {acc.budgetLimit && Number(acc.budgetLimit) > 0
                    ? `Limit: ${currency}${Number(acc.budgetLimit).toLocaleString(undefined, { maximumFractionDigits: 0 })}`
                    : <span className="text-amber-600 dark:text-amber-400 font-medium">No budget</span>}
                </div>
              </div>
            </div>
          ))
        ) : (
          <div className="flex-1 flex items-center justify-center text-xs text-slate-400 py-6">
            {emptyText}
          </div>
        )}
      </div>

      {/* Pagination Footer */}
      <div className="shrink-0 pt-2 mt-auto border-t border-slate-200/60 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
        <span>
          Page {page} of {totalPages}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, page - 1))}
            disabled={page <= 1}
            className="p-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-default"
            title="Previous Page"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="font-semibold text-slate-700 dark:text-slate-300 px-1">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages}
            className="p-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-default"
            title="Next Page"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

function TopExceededTable({
  title,
  items,
  currency = "$",
  page,
  onPageChange,
  emptyText = "No accounts exceeding budget limits",
  onSelect,
}: {
  title: string;
  items: ExceededItem[];
  currency?: string;
  page: number;
  onPageChange: (p: number) => void;
  emptyText?: string;
  onSelect?: (item: ExceededItem) => void;
}) {
  const ITEMS_PER_PAGE = 5;
  const totalPages = Math.max(1, Math.ceil(items.length / ITEMS_PER_PAGE));
  const paginated = items.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE);

  return (
    <div className="flex flex-col min-h-0 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-800/20 p-3.5 overflow-hidden">
      <div className="shrink-0 flex items-center justify-between mb-2 gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <AlertCircle className="h-4 w-4 text-rose-500 shrink-0" />
          <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
            {title}
          </span>
        </div>
        <Badge variant="outline" className="text-[10px] font-semibold text-rose-600 bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 shrink-0">
          {items.length} exceeded
        </Badge>
      </div>

      <div className="flex-1 min-h-0 flex flex-col justify-start divide-y divide-slate-200/60 dark:divide-slate-800 overflow-hidden">
        {paginated.length > 0 ? (
          paginated.map((b, i) => {
            const limit = Number(b.budgetLimit || 0);
            const used = Number(b.spend || 0);
            const pct = b.utilizationPct;

            return (
              <div
                key={i}
                className={`py-1.5 flex flex-col justify-center space-y-1 ${onSelect ? "cursor-pointer hover:bg-rose-50/60 dark:hover:bg-rose-950/20" : ""}`}
                onClick={(e) => {
                  if (!onSelect) return;
                  if ((e.target as HTMLElement).closest("a,button")) return;
                  onSelect(b);
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  {b.href ? (
                    <Link
                      to={b.href}
                      className="text-xs font-semibold text-slate-800 dark:text-slate-100 hover:text-rose-600 dark:hover:text-rose-400 hover:underline transition-colors truncate leading-tight inline-flex items-center gap-1 group/link cursor-pointer max-w-[65%]"
                      title={`View ${b.name} details`}
                    >
                      <span className="truncate">{b.name}</span>
                      <ArrowUpRight className="w-3 h-3 opacity-0 group-hover/link:opacity-100 transition-opacity shrink-0 text-rose-500" />
                    </Link>
                  ) : (
                    <span
                      className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate leading-tight"
                      title={b.name}
                    >
                      {b.name}
                    </span>
                  )}
                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 shrink-0 leading-tight">
                    {currency}{used.toLocaleString(undefined, { maximumFractionDigits: 0 })} / {currency}{limit.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex-1 h-1.5 bg-slate-200/70 dark:bg-slate-700 rounded-full overflow-hidden">
                    <div
                      className="h-full rounded-full bg-rose-500"
                      style={{ width: `${Math.min(100, pct)}%` }}
                    />
                  </div>
                  <span className="text-[10px] font-mono font-bold text-rose-600 dark:text-rose-400 w-10 text-right leading-none">
                    {pct}%
                  </span>
                </div>
              </div>
            );
          })
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-xs text-emerald-600 dark:text-emerald-400 gap-1.5 py-6">
            <CheckCircle2 className="h-5 w-5 text-emerald-500" />
            <span className="font-medium text-slate-600 dark:text-slate-300">{emptyText}</span>
          </div>
        )}
      </div>

      {/* Pagination Footer */}
      <div className="shrink-0 pt-2 mt-auto border-t border-slate-200/60 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
        <span>
          Page {page} of {totalPages}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, page - 1))}
            disabled={page <= 1}
            className="p-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-default"
            title="Previous Page"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="font-semibold text-slate-700 dark:text-slate-300 px-1">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages}
            className="p-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-default"
            title="Next Page"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function MultiCloudOverviewPage() {
  const navigate = useNavigate();
  const { user, logout, isAdmin } = useAuth();
  const { freshness, refresh: refreshFreshness } = useDataFreshness();
  const { records } = useAccountRequests();
  const [isAdminRequestsOpen, setIsAdminRequestsOpen] = useState(false);

  // AWS Account State
  const [awsAccounts, setAwsAccounts] = useState<AccountOption[]>(DEFAULT_AWS_ACCOUNTS);
  const [selectedAwsAccount, setSelectedAwsAccount] = useState<string>("account-1");

  const pendingRequestsCount = useMemo(
    () => records.filter((r) => (r.status || "pending") === "pending").length,
    [records]
  );

  useEffect(() => {
    fetch("/api/aws/accounts")
      .then((res) => {
        if (res.ok) return res.json();
        return fetch("/data/accounts.json").then((r) => (r.ok ? r.json() : null));
      })
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) {
          const formatted = data.map(formatAwsAccount);
          setAwsAccounts(formatted);
          if (!formatted.some((a) => a.id === selectedAwsAccount)) {
            setSelectedAwsAccount(formatted[0].id);
          }
        }
      })
      .catch(() => {});
  }, []);

  const currentAwsAccount = useMemo(
    () => awsAccounts.find((a) => a.id === selectedAwsAccount) || awsAccounts[0],
    [awsAccounts, selectedAwsAccount]
  );
  const awsBasePath = currentAwsAccount?.path || "/data";

  // Latest months for AWS & Azure
  const { data: awsMonthly } = useCsv<MonthTotal>(
    `${awsBasePath}/monthly_totals_last_6_months.csv`
  );
  const { data: azureMonthly } = useCsv<AzureMonthlyTotal>(
    `/data/azure/azure_usage_monthly_totals.csv`
  );

  const awsLatestMonth = useMemo(() => {
    const sorted = (awsMonthly || [])
      .filter((m) => m && m.Month)
      .map((m) => m.Month)
      .sort();
    return sorted.length > 0 ? sorted[sorted.length - 1] : "";
  }, [awsMonthly]);

  const azureLatestMonth = useMemo(() => {
    const sorted = (azureMonthly || [])
      .filter((m) => m && m.Month)
      .map((m) => m.Month)
      .sort();
    return sorted.length > 0 ? sorted[sorted.length - 1] : "";
  }, [azureMonthly]);

  // Governance Summary States
  const [awsSummary, setAwsSummary] = useState<GovernanceSummary | null>(null);
  const [azureSummary, setAzureSummary] = useState<AzureGovernanceSummary | null>(null);
  const [gcpSummary, setGcpSummary] = useState<any>(null);

  const formatMonthName = (mStr: string) => {
    if (!mStr) return "Current";
    const parts = mStr.split("-");
    if (parts.length < 2) return mStr;
    const date = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    if (isNaN(date.getTime())) return mStr;
    return date.toLocaleString("default", { month: "long" });
  };

  const awsMonthLabel = formatMonthName(awsLatestMonth);
  const azureMonthLabel = formatMonthName(azureLatestMonth) || awsMonthLabel;
  const gcpMonthLabel = gcpSummary?.monthLabel || awsMonthLabel || "November";

  // =========================================================================
  // AWS Governance Data
  // =========================================================================

  useEffect(() => {
    let active = true;
    const monthParam = awsLatestMonth ? `&month=${encodeURIComponent(awsLatestMonth)}` : "";
    const apiUrl = `/api/aws/dataset/governance_summary?account=${encodeURIComponent(
      selectedAwsAccount
    )}${monthParam}`;

    fetch(apiUrl)
      .then((res) => {
        if (res.ok) return res.json();
        throw new Error(`API ${res.status}`);
      })
      .then((data) => {
        if (!active) return;
        if (data) setAwsSummary(Array.isArray(data) ? data[0] : data);
      })
      .catch(() => {
        fetch(`${awsBasePath}/governance_summary.json`)
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (active && data) setAwsSummary(data);
          })
          .catch(() => {
            if (active) setAwsSummary(null);
          });
      });

    return () => {
      active = false;
    };
  }, [awsBasePath, selectedAwsAccount, awsLatestMonth]);

  const unbudgetedPath = awsLatestMonth
    ? `${awsBasePath}/unbudgeted_accounts.csv?month=${encodeURIComponent(awsLatestMonth)}`
    : `${awsBasePath}/unbudgeted_accounts.csv`;
  const { data: awsUnbudgeted } = useCsv<UnbudgetedAccountRow>(unbudgetedPath);
  const budgetsPath = awsLatestMonth
    ? `${awsBasePath}/budgets_overview.csv?month=${encodeURIComponent(awsLatestMonth)}`
    : `${awsBasePath}/budgets_overview.csv`;
  const { data: awsBudgets } = useCsv<BudgetOverviewRow>(budgetsPath);

  const [pageAwsSpend, setPageAwsSpend] = useState(1);
  const [pageAwsExceeded, setPageAwsExceeded] = useState(1);
  const [pageAzureSpend, setPageAzureSpend] = useState(1);
  const [pageAzureExceeded, setPageAzureExceeded] = useState(1);
  const [pageGcpSpend, setPageGcpSpend] = useState(1);
  const [pageGcpExceeded, setPageGcpExceeded] = useState(1);

  const [awsAccountMap, setAwsAccountMap] = useState<Map<string, { id: string; rootAccount: string; ownerName?: string | null; email?: string | null; wbsCode?: string | null }>>(new Map());
  const [selectedExceeded, setSelectedExceeded] = useState<ExceededItem | null>(null);
  const [exceededNotes, setExceededNotes] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("overBudgetAccountNotes") || "{}");
    } catch {
      return {};
    }
  });
  const updateExceededNote = (key: string, text: string) => {
    setExceededNotes((prev) => {
      const next = { ...prev };
      if (text.trim()) next[key] = text;
      else delete next[key];
      localStorage.setItem("overBudgetAccountNotes", JSON.stringify(next));
      return next;
    });
  };
  const exceededKey = (it: ExceededItem) => `${it.provider}:${it.id || it.name}`;
  const [resolvedItems, setResolvedItems] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("overBudgetResolved") || "{}");
    } catch {
      return {};
    }
  });
  const setResolved = (key: string, on: boolean) => {
    setResolvedItems((prev) => {
      const next = { ...prev };
      if (on) next[key] = true;
      else delete next[key];
      localStorage.setItem("overBudgetResolved", JSON.stringify(next));
      return next;
    });
  };
  const pickOwner = (row: any) => ({
    name: row?.ownerName ?? row?.Owner ?? row?.owner ?? row?.["Owner Name"] ?? null,
    email: row?.email ?? row?.ownerEmail ?? row?.Email ?? row?.["Owner Email"] ?? null,
    wbs: row?.wbsCode ?? row?.WBS ?? row?.["WBS Code"] ?? null,
  });

  useEffect(() => {
    const accIds = awsAccounts.length > 0 ? awsAccounts.map((a) => a.id) : ["account-1", "account-2"];
    Promise.all(
      accIds.map((accId) =>
        fetch(`/api/aws/linked-accounts?account=${encodeURIComponent(accId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      )
    ).then((results) => {
      const m = new Map<string, { id: string; rootAccount: string; ownerName?: string | null; email?: string | null; wbsCode?: string | null }>();
      const normalize = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const metaTokens = new Set([
        "csa", "dap", "gbl", "ind", "us", "uk", "eu", "apac", "bfs", "ins", "tvl", "oth",
        "prod", "prd", "dev", "uat", "poc", "np", "nonprod", "test", "qa", "stg", "dr", "aws",
        "cof", "practice",
      ]);
      const getCore = (s: string) => {
        const tokens = String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
        const core = tokens.filter((t) => !metaTokens.has(t));
        return (core.length > 0 ? core : tokens).join("");
      };

      results.forEach((data) => {
        if (!data || !Array.isArray(data.accounts)) return;
        const rootAcc = data.rootAccount?.id || "account-1";
        data.accounts.forEach((acc: any) => {
          if (!acc.linkedAccountId) return;
          const val = { id: String(acc.linkedAccountId).trim(), rootAccount: rootAcc, ownerName: acc.ownerName, email: acc.email, wbsCode: acc.wbsCode };
          const id = String(acc.linkedAccountId).trim();
          m.set(id, val);
          if (acc.accountName) {
            const name = String(acc.accountName).trim();
            m.set(name.toLowerCase(), val);
            const norm = normalize(name);
            if (norm) m.set(norm, val);
            const core = getCore(name);
            if (core) m.set(core, val);
          }
        });
      });
      setAwsAccountMap(m);
    });
  }, [awsAccounts]);

  useEffect(() => {
    setPageAwsSpend(1);
    setPageAwsExceeded(1);
  }, [selectedAwsAccount]);

  const resolveAwsTarget = (id?: string, name?: string) => {
    let resolved = id ? awsAccountMap.get(id.trim()) : undefined;
    if (!resolved && name) {
      const metaTokens = ["csa", "dap", "gbl", "ind", "us", "uk", "eu", "apac", "bfs", "ins", "tvl", "oth", "prod", "prd", "dev", "uat", "poc", "np", "nonprod", "test", "qa", "stg", "dr", "aws", "cof", "practice"];
      const core = name.toLowerCase().split(/[^a-z0-9]+/).filter((t) => !metaTokens.includes(t)).join("");
      resolved =
        awsAccountMap.get(name.toLowerCase().trim()) ||
        awsAccountMap.get(name.toLowerCase().replace(/[^a-z0-9]/g, "")) ||
        awsAccountMap.get(core);
    }
    const targetId = resolved?.id || id || name || "";
    const rootAcc = resolved?.rootAccount || selectedAwsAccount || "account-1";
    return { targetId, rootAcc };
  };

  // Top 10 Accounts for AWS
  const top10AwsSpend: SpendItem[] = useMemo(() => {
    const list: SpendItem[] = [];
    const seen = new Set<string>();

    const buildAwsHref = (id?: string, name?: string) => {
      const { targetId, rootAcc } = resolveAwsTarget(id, name);
      if (!targetId) return undefined;
      const monthParam = awsLatestMonth ? `&month=${encodeURIComponent(awsLatestMonth)}` : "";
      return `/linked-accounts/${encodeURIComponent(targetId)}?account=${encodeURIComponent(rootAcc)}${monthParam}`;
    };

    (awsBudgets || []).forEach((b) => {
      if (!b || !b["Budget Name"]) return;
      const name = b["Budget Name"];
      if (/^org[-_\s]?total/i.test(name.trim())) return;
      const { targetId } = resolveAwsTarget(b["Account ID"], name);
      const id = targetId || b["Account ID"] || "";
      const spend = Number(b["Current Used"] ?? b["Current Spend"] ?? 0);
      const limit = Number(b.Limit ?? b["Budget Limit"] ?? 0);
      seen.add(id || name);
      list.push({
        name,
        id,
        spend,
        budgetLimit: limit > 0 ? limit : null,
        href: buildAwsHref(id, name),
      });
    });

    (awsUnbudgeted || []).forEach((u) => {
      if (!u || !u["Account Name"]) return;
      const name = u["Account Name"];
      const { targetId } = resolveAwsTarget(u["Account ID"], name);
      const id = targetId || u["Account ID"] || "";
      if (seen.has(id || name)) return;
      const spend = Number(u["Current Month Spend"] || 0);
      list.push({
        name,
        id,
        spend,
        budgetLimit: null,
        href: buildAwsHref(id, name),
      });
    });

    return list.sort((a, b) => b.spend - a.spend).slice(0, 10);
  }, [awsBudgets, awsUnbudgeted, awsAccountMap, selectedAwsAccount, awsLatestMonth]);

  const allAwsExceeded: ExceededItem[] = useMemo(() => {
    const list: ExceededItem[] = [];

    const buildAwsHref = (id?: string, name?: string) => {
      const { targetId, rootAcc } = resolveAwsTarget(id, name);
      if (!targetId) return undefined;
      const monthParam = awsLatestMonth ? `&month=${encodeURIComponent(awsLatestMonth)}` : "";
      return `/linked-accounts/${encodeURIComponent(targetId)}?account=${encodeURIComponent(rootAcc)}${monthParam}`;
    };

    (awsBudgets || []).forEach((b) => {
      if (!b || !b["Budget Name"]) return;
      const name = b["Budget Name"];
      if (/^org[-_\s]?total/i.test(name.trim())) return;
      const { targetId } = resolveAwsTarget(b["Account ID"], name);
      const id = targetId || b["Account ID"] || "";
      const limit = Number(b.Limit ?? b["Budget Limit"] ?? 0);
      const spend = Number(b["Current Used"] ?? b["Current Spend"] ?? 0);
      const pct = limit > 0 ? Math.round((spend / limit) * 100) : 0;
      const isExceeded = b["Threshold Status"]?.toLowerCase().includes("exceeded") || pct >= 100;
      if (isExceeded) {
        list.push({
          provider: "aws",
          owner: (() => {
            const o = awsAccountMap.get(String(id).trim()) || awsAccountMap.get(name.toLowerCase().trim());
            return { name: o?.ownerName, email: o?.email, wbs: o?.wbsCode };
          })(),
          name,
          id,
          spend,
          budgetLimit: limit,
          utilizationPct: pct,
          href: buildAwsHref(id, name),
        });
      }
    });
    return list.sort((a, b) => b.spend - a.spend);
  }, [awsBudgets, awsAccountMap, selectedAwsAccount, awsLatestMonth]);
  const top10AwsExceeded = allAwsExceeded.slice(0, 10);

  // =========================================================================
  // Azure Governance Data
  // =========================================================================
  const [azureBudgets, setAzureBudgets] = useState<AzureBudgetRow[]>([]);
  const [azureUnbudgeted, setAzureUnbudgeted] = useState<any[]>([]);
  const [syncingAzure, setSyncingAzure] = useState(false);

  const loadAzureData = () => {
    const monthParam = azureLatestMonth
      ? `?month=${encodeURIComponent(azureLatestMonth)}`
      : "";
    Promise.all([
      fetch(`/api/azure/dataset/governance_summary${monthParam}`).then((r) =>
        r.ok ? r.json() : null
      ),
      fetch(`/api/azure/dataset/budgets_overview${monthParam}`).then((r) =>
        r.ok ? r.json() : []
      ),
      fetch(`/api/azure/dataset/unbudgeted_accounts${monthParam}`).then((r) =>
        r.ok ? r.json() : []
      ),
    ])
      .then(([summaryData, budgetsData, unbudgetedData]) => {
        if (summaryData) setAzureSummary(summaryData);
        if (Array.isArray(budgetsData)) setAzureBudgets(budgetsData);
        if (Array.isArray(unbudgetedData)) setAzureUnbudgeted(unbudgetedData);
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadAzureData();
  }, [azureLatestMonth]);

  const top10AzureSpend: SpendItem[] = useMemo(() => {
    const list: SpendItem[] = [];
    const seen = new Set<string>();

    const buildAzureHref = (id?: string, name?: string) => {
      const cleanSubId = (id || name || "").replace(/^\/?subscriptions\//i, "");
      if (!cleanSubId) return undefined;
      const monthQuery = azureLatestMonth ? `?month=${encodeURIComponent(azureLatestMonth)}` : "";
      const nameQuery = name ? `${monthQuery ? "&" : "?"}name=${encodeURIComponent(name)}` : "";
      return `/azure/subscriptions/${encodeURIComponent(cleanSubId)}${monthQuery}${nameQuery}`;
    };

    (azureBudgets || []).forEach((b) => {
      if (!b) return;
      const name = b["Linked Account"] || b["Account ID"] || "Subscription";
      const id = b["Account ID"] || "";
      const spend = azureInrToUsd(b["Actual Spend"] || 0, "INR");
      const limit = azureInrToUsd(b["Budget Limit"] || 0, "INR");
      seen.add(id || name);
      list.push({
        name,
        id,
        budgetName: b["Budget Name"] || "",
        spend,
        budgetLimit: limit > 0 ? limit : null,
        href: buildAzureHref(id, name),
      });
    });

    (azureUnbudgeted || []).forEach((u) => {
      if (!u) return;
      const name = u["Linked Account"] || u["Account ID"] || "Subscription";
      const id = u["Account ID"] || "";
      if (seen.has(id || name)) return;
      const spend = azureInrToUsd(u.Cost || u["Actual Spend"] || 0, "INR");
      list.push({
        name,
        id,
        spend,
        budgetLimit: null,
        href: buildAzureHref(id, name),
      });
    });

    return list.sort((a, b) => b.spend - a.spend).slice(0, 10);
  }, [azureBudgets, azureUnbudgeted, azureLatestMonth]);

  const allAzureExceeded: ExceededItem[] = useMemo(() => {
    const list: ExceededItem[] = [];

    const buildAzureHref = (id?: string, name?: string) => {
      const cleanSubId = (id || name || "").replace(/^\/?subscriptions\//i, "");
      if (!cleanSubId) return undefined;
      const monthQuery = azureLatestMonth ? `?month=${encodeURIComponent(azureLatestMonth)}` : "";
      const nameQuery = name ? `${monthQuery ? "&" : "?"}name=${encodeURIComponent(name)}` : "";
      return `/azure/subscriptions/${encodeURIComponent(cleanSubId)}${monthQuery}${nameQuery}`;
    };

    (azureBudgets || []).forEach((b) => {
      if (!b) return;
      const name = b["Linked Account"] || b["Account ID"] || "Subscription";
      const id = b["Account ID"] || "";
      const rawSpend = Number(b["Actual Spend"] || 0);
      const rawLimit = Number(b["Budget Limit"] || 0);
      const spend = azureInrToUsd(rawSpend, "INR");
      const limit = azureInrToUsd(rawLimit, "INR");
      const pct = Number(b["% Utilized"] || (rawLimit > 0 ? Math.round((rawSpend / rawLimit) * 100) : 0));
      const isExceeded = b.Status === "Exceeded" || pct >= 100;
      if (isExceeded) {
        list.push({
          provider: "azure",
          owner: pickOwner(b),
          name,
          id,
          spend,
          budgetLimit: limit,
          utilizationPct: pct,
          href: buildAzureHref(id, name),
        });
      }
    });
    return list.sort((a, b) => b.spend - a.spend);
  }, [azureBudgets, azureLatestMonth]);
  const top10AzureExceeded = allAzureExceeded.slice(0, 10);

  // =========================================================================
  // GCP Governance Data
  // =========================================================================
  const [gcpBudgets, setGcpBudgets] = useState<any[]>([]);
  const [gcpProjects, setGcpProjects] = useState<any[]>([]);

  const loadGcpData = () => {
    Promise.all([
      fetch("/api/gcp/summary").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/gcp/budgets").then((r) => (r.ok ? r.json() : [])),
      fetch("/api/gcp/projects").then((r) => (r.ok ? r.json() : [])),
    ])
      .then(([summaryData, budgetsData, projectsData]) => {
        if (summaryData) setGcpSummary(summaryData);
        if (Array.isArray(budgetsData)) setGcpBudgets(budgetsData);
        if (Array.isArray(projectsData)) setGcpProjects(projectsData);
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadGcpData();
  }, []);

  const top10GcpSpend: SpendItem[] = useMemo(() => {
    const list: SpendItem[] = [];
    const seen = new Set<string>();

    (gcpProjects || []).forEach((p: any) => {
      const name = p.name || p.projectName || p.projectId || "GCP Project";
      const id = p.projectId || p.id || "";
      const spend = Number(p.currentSpend || p.cost || 0);
      const limit = Number(p.budgetLimit || 0);
      seen.add(id || name);
      list.push({
        name,
        id,
        spend,
        budgetLimit: limit > 0 ? limit : null,
        href: "/gcp/projects",
      });
    });

    (gcpBudgets || []).forEach((b: any) => {
      const name = b["Linked Account"] || b.name || "GCP Project";
      const id = b["Account ID"] || b.id || "";
      if (seen.has(id || name)) return;
      const spend = Number(b["Actual Spend"] || b.currentSpend || 0);
      const limit = Number(b["Budget Limit"] || b.budgetLimit || 0);
      list.push({
        name,
        id,
        spend,
        budgetLimit: limit > 0 ? limit : null,
        href: "/gcp/projects",
      });
    });

    return list.sort((a, b) => b.spend - a.spend).slice(0, 10);
  }, [gcpProjects, gcpBudgets]);

  const allGcpExceeded: ExceededItem[] = useMemo(() => {
    const list: ExceededItem[] = [];
    const seen = new Set<string>();

    (gcpProjects || []).forEach((p: any) => {
      const name = p.name || p.projectName || p.projectId || "GCP Project";
      const id = p.projectId || p.id || "";
      const spend = Number(p.currentSpend || p.cost || 0);
      const limit = Number(p.budgetLimit || 0);
      const pct = Number(p.utilizationPct || (limit > 0 ? Math.round((spend / limit) * 100) : 0));
      const isExceeded = p.status === "Exceeded" || pct >= 100;
      if (isExceeded && limit > 0) {
        seen.add(id || name);
        list.push({
          provider: "gcp",
          owner: pickOwner(p),
          name,
          id,
          spend,
          budgetLimit: limit,
          utilizationPct: pct,
          href: "/gcp/projects",
        });
      }
    });

    (gcpBudgets || []).forEach((b: any) => {
      const name = b["Linked Account"] || b.name || "GCP Project";
      const id = b["Account ID"] || b.id || "";
      if (seen.has(id || name)) return;
      const spend = Number(b["Actual Spend"] || b.currentSpend || 0);
      const limit = Number(b["Budget Limit"] || b.budgetLimit || 0);
      const pct = Number(b["% Utilized"] || (limit > 0 ? Math.round((spend / limit) * 100) : 0));
      const isExceeded = b.Status === "Exceeded" || pct >= 100;
      if (isExceeded && limit > 0) {
        list.push({
          provider: "gcp",
          owner: pickOwner(b),
          name,
          id,
          spend,
          budgetLimit: limit,
          utilizationPct: pct,
          href: "/gcp/projects",
        });
      }
    });

    return list.sort((a, b) => b.spend - a.spend);
  }, [gcpProjects, gcpBudgets]);
  const top10GcpExceeded = allGcpExceeded.slice(0, 10);

  const handleSyncAzureBudgets = async () => {
    setSyncingAzure(true);
    try {
      const res = await fetch("/api/azure/budgets/sync", { method: "POST" });
      if (res.ok) {
        loadAzureData();
        refreshFreshness();
      }
    } catch {
      // ignore
    } finally {
      setSyncingAzure(false);
    }
  };

  const azureTotalAccounts =
    azureSummary?.totalAccounts || azureBudgets.length || azureUnbudgeted.length || 0;
  const azureBudgetedAccounts =
    azureSummary?.budgetedAccounts ||
    azureBudgets.filter(
      (b) => b.Status === "On Track" || b.Status === "Warning" || b.Status === "Exceeded"
    ).length;
  const azurePermissionDenied =
    azureSummary?.permissionDeniedAccounts ||
    azureBudgets.filter((b) => b.Status === "Permission Denied").length;
  const azureCoveragePct =
    azureTotalAccounts > 0
      ? Math.round((azureBudgetedAccounts / azureTotalAccounts) * 100)
      : 0;

  const awsBudgetedSpendPct = useMemo(() => {
    if (!awsSummary || !awsSummary.activeSpendTotal) return 50;
    return Math.max(
      5,
      Math.min(
        95,
        Math.round((awsSummary.spendUnderBudget / awsSummary.activeSpendTotal) * 100)
      )
    );
  }, [awsSummary]);

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  return (
    <TooltipProvider>
      <div className="min-h-screen w-full overflow-x-hidden bg-slate-100/80 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased flex flex-col">
        {/* ================================================================= */}
        {/* CLEAN TOP BAR                                                     */}
        {/* ================================================================= */}
        <header className="shrink-0 h-14 flex items-center justify-between border-b border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 px-5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-tr from-indigo-600 to-violet-500 text-white shadow-sm">
              <Cloud className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-sm sm:text-base font-bold tracking-tight text-slate-900 dark:text-white truncate">
                  Cloud Cost Intelligence
                </h1>
                <span className="hidden sm:inline-flex items-center rounded-full bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-0.5 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 border border-indigo-200/60 dark:border-indigo-800 shrink-0">
                  Executive Portal
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Multi-Cloud Governance &amp; Budgets Command Center
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => navigate("/newrequest")}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 text-indigo-500" />
              <span className="hidden sm:inline">New Request</span>
            </button>

            {isAdmin && (
              <button
                onClick={() => setIsAdminRequestsOpen(true)}
                className="relative inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                <Inbox className="w-3.5 h-3.5 text-indigo-500" />
                <span className="hidden sm:inline">Requests</span>
                {pendingRequestsCount > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-bold text-white">
                    {pendingRequestsCount}
                  </span>
                )}
              </button>
            )}

            <div className="flex items-center gap-2.5 pl-2.5 border-l border-slate-200 dark:border-slate-800">
              <div className="hidden md:flex flex-col text-right">
                <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center justify-end gap-1">
                  {user?.name || "Admin"}
                  <Shield className="w-3 h-3 text-indigo-500" />
                </span>
                <span className="text-[10px] text-slate-400">{user?.email}</span>
              </div>
              <button
                onClick={handleLogout}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 dark:border-rose-900/50 bg-rose-50/70 dark:bg-rose-950/30 text-rose-600 dark:text-rose-400 hover:bg-rose-100 px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer"
                title="Sign Out"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          </div>
        </header>

        {/* ================================================================= */}
        {/* MULTI-CLOUD EXECUTIVE COMMAND CENTER (AWS | AZURE | GCP)          */}
        {/* ================================================================= */}
        <main className="flex-1 p-4 sm:p-5 space-y-5">
          <DataFreshnessBanner provider="all" selectedAwsAccount={selectedAwsAccount} />
          {isAdmin && (allAwsExceeded.length + allAzureExceeded.length + allGcpExceeded.length) > 0 && (
            <button
              type="button"
              onClick={() => document.getElementById("all-over-budget")?.scrollIntoView({ behavior: "smooth" })}
              className="w-full flex items-center justify-between rounded-lg border border-rose-300 bg-rose-50 dark:bg-rose-950/30 px-4 py-2 text-xs text-rose-700 dark:text-rose-300 hover:bg-rose-100 cursor-pointer"
            >
              <span className="font-semibold">
                {allAwsExceeded.length + allAzureExceeded.length + allGcpExceeded.length} accounts are over budget across AWS, Azure and GCP
              </span>
              <span className="underline">View all ↓</span>
            </button>
          )}
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
          {/* =============================================================== */}
          {/* =============================================================== */}
          {/* LEFT PORTAL CARD: AWS                                           */}
          {/* =============================================================== */}
          <div className="flex flex-col min-h-[560px] rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm overflow-hidden">
            {/* Portal Top Banner: 2-Row Layout */}
            <div className="shrink-0 px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-gradient-to-r from-indigo-50/60 via-white to-amber-50/40 dark:from-indigo-950/30 dark:via-slate-900 dark:to-slate-900 flex flex-col gap-2.5">
              {/* Row 1: Brand & Primary Action */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-9 w-9 shrink-0 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 font-extrabold text-xs shadow-2xs">
                    AWS
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      AWS
                    </h2>
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold px-2 py-0 bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800 shrink-0"
                    >
                      {awsMonthLabel}
                    </Badge>
                  </div>
                </div>

                <button
                  onClick={() =>
                    navigate(`/aws?account=${encodeURIComponent(selectedAwsAccount)}`)
                  }
                  className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 text-[11px] font-semibold shadow-xs transition-all cursor-pointer whitespace-nowrap shrink-0"
                >
                  <span>Enter AWS</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Row 2: Data Freshness & Account Controls */}
              <div className="flex items-center justify-between gap-1.5 pt-0.5 flex-wrap">
                {(() => {
                  const awsAccFresh = freshness?.aws?.accounts?.[selectedAwsAccount];
                  const awsTs = awsAccFresh?.lastUpdatedAt || freshness?.aws?.lastUpdatedAt;
                  return (
                    <span
                      className="inline-flex items-center gap-1 text-[10px] font-medium font-mono text-slate-500 dark:text-slate-400 truncate"
                      title={
                        awsTs
                          ? `AWS (${awsAccFresh?.name || selectedAwsAccount})\nSchedule: ${freshness?.aws?.schedule || "Daily (Midnight)"}\nLast updated: ${formatFreshnessFull(awsTs)}`
                          : "AWS daily midnight sync"
                      }
                    >
                      <Clock className="w-3 h-3 text-amber-500 shrink-0" />
                      <span className="truncate">
                        {awsTs ? formatFreshnessShort(awsTs) : "Daily midnight sync"}
                      </span>
                    </span>
                  );
                })()}
                <div className="flex items-center gap-1.5 ml-auto">
                {awsAccounts.length > 1 && (
                  <div className="inline-flex items-center rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 border border-slate-200/80 dark:border-slate-700">
                    {awsAccounts.map((acc) => {
                      const active = acc.id === selectedAwsAccount;
                      const label =
                        acc.accountName?.replace(/^AWS-?/i, "") ||
                        (acc.id === "account-2" ? "Coforge" : "Encora");
                      return (
                        <button
                          key={acc.id}
                          type="button"
                          onClick={() => setSelectedAwsAccount(acc.id)}
                          className={`px-2 py-0.5 text-[10px] font-semibold rounded-md transition-all cursor-pointer whitespace-nowrap ${
                            active
                              ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs"
                              : "text-slate-500 hover:text-slate-900 dark:hover:text-slate-200"
                          }`}
                          title={acc.name}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}

                <button
                  onClick={() => navigate("/linked-accounts")}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Layers className="w-3 h-3 text-indigo-500" />
                  <span>Accounts</span>
                </button>
                </div>
              </div>
            </div>

            {/* Portal Body */}
            <div className="flex-1 min-h-0 p-4 flex flex-col justify-between gap-3.5 overflow-hidden">
              {/* Visual Gauges & Key KPIs Strip */}
              <div className="shrink-0 grid grid-cols-12 gap-3">
                {/* Gauge Card: Budget Coverage + Org Accounts */}
                <div className="col-span-12 sm:col-span-5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex items-center gap-3 min-w-0">
                  <CoverageGauge
                    percentage={awsSummary?.budgetCoveragePct || 0}
                    colorClass="text-emerald-500"
                    size={48}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-800 dark:text-slate-100">
                      <span>Coverage</span>
                      <span className="text-emerald-600 dark:text-emerald-400 font-bold">{awsSummary?.budgetCoveragePct || 0}%</span>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Total accounts:</span>
                      <strong className="font-bold text-slate-800 dark:text-slate-200">{awsSummary ? awsSummary.totalAccounts : "--"}</strong>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Budgets defined:</span>
                      <strong className="font-bold text-emerald-600 dark:text-emerald-400">{awsSummary ? awsSummary.accountsWithBudget : "--"}</strong>
                    </div>
                  </div>
                </div>

                {/* Spend & Limits Card */}
                <div className="col-span-12 sm:col-span-7 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex flex-col justify-between min-w-0">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total spend:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        ${awsSummary ? awsSummary.activeSpendTotal.toLocaleString(undefined, { maximumFractionDigits: 0 }) : "--"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total budget:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        ${awsSummary ? awsSummary.sumBudgetLimits.toLocaleString(undefined, { maximumFractionDigits: 0 }) : "--"}
                      </span>
                    </div>
                  </div>

                  <div className="mt-2 pt-1.5 border-t border-slate-200/60 dark:border-slate-700/60">
                    <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 mb-1">
                      <span>{awsSummary && awsSummary.sumBudgetLimits > 0 ? Math.round((awsSummary.activeSpendTotal / awsSummary.sumBudgetLimits) * 100) : 0}% of budget utilized</span>
                      <span className={awsSummary && awsSummary.activeSpendTotal > awsSummary.sumBudgetLimits ? "text-rose-600 font-semibold" : "text-emerald-600 font-semibold"}>
                        {awsSummary && awsSummary.activeSpendTotal > awsSummary.sumBudgetLimits ? "Exceeded" : "Under limit"}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${awsSummary && awsSummary.activeSpendTotal > awsSummary.sumBudgetLimits ? "bg-rose-500" : "bg-emerald-500"}`}
                        style={{ width: `${Math.min(100, awsSummary && awsSummary.sumBudgetLimits > 0 ? Math.round((awsSummary.activeSpendTotal / awsSummary.sumBudgetLimits) * 100) : 0)}%` }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Side-by-Side: Top 10 by Spend & Top 10 Exceeded */}
              <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2 gap-3.5 overflow-hidden">
                <TopSpendTable
                  title="Top 10 Accounts by Spend"
                  items={top10AwsSpend}
                  currency="$"
                  page={pageAwsSpend}
                  onPageChange={setPageAwsSpend}
                  emptyText="No spending accounts found"
                />
                <TopExceededTable
                  title="Top 10 Accounts Exceeding Budget"
                  items={top10AwsExceeded}
                  currency="$"
                  page={pageAwsExceeded}
                  onPageChange={setPageAwsExceeded}
                  emptyText="No accounts exceeding budget limits"
                  onSelect={isAdmin ? setSelectedExceeded : undefined}
                />
              </div>
            </div>
          </div>

          {/* =============================================================== */}
          {/* MIDDLE PORTAL CARD: AZURE                                       */}
          {/* =============================================================== */}
          <div className="flex flex-col min-h-[560px] rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm overflow-hidden">
            {/* Portal Top Banner: 2-Row Layout */}
            <div className="shrink-0 px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-gradient-to-r from-sky-50/70 via-white to-blue-50/40 dark:from-sky-950/30 dark:via-slate-900 dark:to-slate-900 flex flex-col gap-2.5">
              {/* Row 1: Brand & Primary Action */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-9 w-9 shrink-0 rounded-xl bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-600 dark:text-sky-400 font-extrabold text-xs shadow-2xs">
                    AZ
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      Azure
                    </h2>
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold px-2 py-0 bg-white dark:bg-slate-800 text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-800 shrink-0"
                    >
                      {azureMonthLabel}
                    </Badge>
                  </div>
                </div>

                <button
                  onClick={() => navigate("/azure")}
                  className="inline-flex items-center gap-1 rounded-xl bg-sky-600 hover:bg-sky-700 text-white px-3 py-1.5 text-[11px] font-semibold shadow-xs transition-all cursor-pointer whitespace-nowrap shrink-0"
                >
                  <span>Enter Azure</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Row 2: Data Freshness & Secondary Action Controls */}
              <div className="flex items-center justify-between gap-1.5 pt-0.5 flex-wrap">
                {(() => {
                  const az = freshness?.azure;
                  const azTs = az?.lastUpdatedAt;
                  const tipLines = [
                    `Azure · Schedule: ${az?.schedule || "Daily (Midnight)"}`,
                    `Cost report: ${formatFreshnessFull(az?.costReportAt)}`,
                    `FOCUS ingestion: ${formatFreshnessFull(az?.ingestionAt)}`,
                    `Budgets sync: ${formatFreshnessFull(az?.budgetsSyncedAt)}`,
                  ].join("\n");
                  return (
                    <span
                      className="inline-flex items-center gap-1 text-[10px] font-medium font-mono text-slate-500 dark:text-slate-400 truncate"
                      title={tipLines}
                    >
                      <Clock className="w-3 h-3 text-sky-500 shrink-0" />
                      <span className="truncate">
                        {azTs ? formatFreshnessShort(azTs) : "Daily midnight sync"}
                      </span>
                    </span>
                  );
                })()}
                <div className="flex items-center gap-1.5 ml-auto">
                <button
                  onClick={handleSyncAzureBudgets}
                  disabled={syncingAzure}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${syncingAzure ? "animate-spin text-sky-600" : ""}`}
                  />
                  <span>{syncingAzure ? "Syncing..." : "Sync"}</span>
                </button>

                <button
                  onClick={() => navigate("/azure/subscriptions")}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Layers className="w-3 h-3 text-sky-500" />
                  <span>Subscriptions</span>
                </button>
                </div>
              </div>
            </div>

            {/* Portal Body */}
            <div className="flex-1 min-h-0 p-4 flex flex-col justify-between gap-3.5 overflow-hidden">
              {/* Visual Gauges & Key KPIs Strip */}
              <div className="shrink-0 grid grid-cols-12 gap-3">
                {/* Gauge Card: Azure Coverage */}
                <div className="col-span-12 sm:col-span-5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex items-center gap-3 min-w-0">
                  <CoverageGauge
                    percentage={azureCoveragePct}
                    colorClass="text-sky-500"
                    size={48}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-800 dark:text-slate-100">
                      <span>Coverage</span>
                      <span className="text-sky-600 dark:text-sky-400 font-bold">{azureCoveragePct}%</span>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Total accounts:</span>
                      <strong className="font-bold text-slate-800 dark:text-slate-200">{azureTotalAccounts}</strong>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Budgets defined:</span>
                      <strong className="font-bold text-emerald-600 dark:text-emerald-400">{azureBudgetedAccounts}</strong>
                    </div>
                  </div>
                </div>

                {/* Spend & Limits Card */}
                <div className="col-span-12 sm:col-span-7 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex flex-col justify-between min-w-0">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total spend:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        {formatAzureUsd(azureSummary?.activeSpend || 0, "INR", { maximumFractionDigits: 0 })}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total budget:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        {formatAzureUsd(azureSummary?.totalBudgetedSpend || 0, "INR", { maximumFractionDigits: 0 })}
                      </span>
                    </div>
                  </div>

                  <div className="mt-2 pt-1.5 border-t border-slate-200/60 dark:border-slate-700/60">
                    <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 mb-1">
                      <span>{azureSummary && azureSummary.totalBudgetedSpend && azureSummary.totalBudgetedSpend > 0 ? Math.round(((azureSummary.activeSpend || 0) / azureSummary.totalBudgetedSpend) * 100) : 0}% of budget utilized</span>
                      <span className={azureSummary && (azureSummary.activeSpend || 0) > (azureSummary.totalBudgetedSpend || 0) ? "text-rose-600 font-semibold" : "text-emerald-600 font-semibold"}>
                        {azureSummary && (azureSummary.activeSpend || 0) > (azureSummary.totalBudgetedSpend || 0) ? "Exceeded" : "Under limit"}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${azureSummary && (azureSummary.activeSpend || 0) > (azureSummary.totalBudgetedSpend || 0) ? "bg-rose-500" : "bg-emerald-500"}`}
                        style={{ width: `${Math.min(100, azureSummary && azureSummary.totalBudgetedSpend && azureSummary.totalBudgetedSpend > 0 ? Math.round(((azureSummary.activeSpend || 0) / azureSummary.totalBudgetedSpend) * 100) : 0)}%` }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Side-by-Side: Top 10 by Spend & Top 10 Exceeded */}
              <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2 gap-3.5 overflow-hidden">
                <TopSpendTable
                  title="Top 10 Subscriptions by Spend"
                  items={top10AzureSpend}
                  currency="$"
                  page={pageAzureSpend}
                  onPageChange={setPageAzureSpend}
                  emptyText="No Azure subscriptions found"
                />
                <TopExceededTable
                  title="Top 10 Subscriptions Exceeding Budget"
                  items={top10AzureExceeded}
                  currency="$"
                  page={pageAzureExceeded}
                  onPageChange={setPageAzureExceeded}
                  emptyText="No subscriptions exceeding budget limits"
                  onSelect={isAdmin ? setSelectedExceeded : undefined}
                />
              </div>
            </div>
          </div>

          {/* =============================================================== */}
          {/* RIGHT PORTAL CARD: GCP                                          */}
          {/* =============================================================== */}
          <div className="flex flex-col min-h-[560px] rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm overflow-hidden">
            {/* Portal Top Banner: 2-Row Layout */}
            <div className="shrink-0 px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-gradient-to-r from-blue-50/70 via-white to-indigo-50/40 dark:from-blue-950/30 dark:via-slate-900 dark:to-slate-900 flex flex-col gap-2.5">
              {/* Row 1: Brand & Primary Action */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-9 w-9 shrink-0 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-600 dark:text-blue-400 font-extrabold text-xs shadow-2xs">
                    GCP
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                      GCP
                    </h2>
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold px-2 py-0 bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 border-blue-200 dark:border-blue-800 shrink-0"
                    >
                      {gcpMonthLabel}
                    </Badge>
                  </div>
                </div>

                <button
                  onClick={() => navigate("/gcp")}
                  className="inline-flex items-center gap-1 rounded-xl bg-blue-600 hover:bg-blue-700 text-white px-3 py-1.5 text-[11px] font-semibold shadow-xs transition-all cursor-pointer whitespace-nowrap shrink-0"
                >
                  <span>Enter GCP</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Row 2: Data Freshness & Secondary Action Controls */}
              <div className="flex items-center justify-between gap-1.5 pt-0.5 flex-wrap">
                {(() => {
                  const gcp = freshness?.gcp;
                  const dataTs = gcp?.latestExportAt || gcp?.latestUsageAt;
                  const isLive = gcp?.mode !== "demo";
                  const tipLines = [
                    `GCP · ${gcp?.schedule || "Live (Real-time BigQuery)"}`,
                    `Latest billing export: ${formatFreshnessFull(gcp?.latestExportAt)}`,
                    `Latest usage record: ${formatFreshnessFull(gcp?.latestUsageAt)}`,
                    `Checked: ${formatFreshnessFull(gcp?.queriedAt)}`,
                  ].join("\n");
                  return (
                    <span
                      className="inline-flex items-center gap-1.5 text-[10px] font-medium text-slate-500 dark:text-slate-400 truncate"
                      title={tipLines}
                    >
                      <span
                        className={`h-2 w-2 rounded-full shrink-0 ${
                          isLive ? "bg-emerald-500" : "bg-amber-400"
                        }`}
                      />
                      <span className="truncate font-mono">
                        {isLive
                          ? dataTs
                            ? `Live · ${formatFreshnessShort(dataTs)}`
                            : "Live BigQuery (real-time)"
                          : "Demo dataset"}
                      </span>
                    </span>
                  );
                })()}
                <div className="flex items-center gap-1.5 ml-auto">
                <button
                  onClick={() => navigate("/gcp/projects")}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Layers className="w-3 h-3 text-blue-500" />
                  <span>Projects</span>
                </button>
                </div>
              </div>
            </div>

            {/* Portal Body */}
            <div className="flex-1 min-h-0 p-4 flex flex-col justify-between gap-3.5 overflow-hidden">
              {/* Visual Gauges & Key KPIs Strip */}
              <div className="shrink-0 grid grid-cols-12 gap-3">
                {/* Gauge Card: GCP Coverage */}
                <div className="col-span-12 sm:col-span-5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex items-center gap-3 min-w-0">
                  <CoverageGauge
                    percentage={gcpSummary?.budgetCoveragePct || 95}
                    colorClass="text-blue-500"
                    size={48}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-1 text-xs font-bold text-slate-800 dark:text-slate-100">
                      <span>Coverage</span>
                      <span className="text-blue-600 dark:text-blue-400 font-bold">{gcpSummary?.budgetCoveragePct || 95}%</span>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Total accounts:</span>
                      <strong className="font-bold text-slate-800 dark:text-slate-200">{gcpSummary?.totalAccounts || 22}</strong>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center justify-between">
                      <span className="text-slate-500 dark:text-slate-400">Budgets defined:</span>
                      <strong className="font-bold text-emerald-600 dark:text-emerald-400">{gcpSummary?.budgetedAccounts || 21}</strong>
                    </div>
                  </div>
                </div>

                {/* Spend & Limits Card */}
                <div className="col-span-12 sm:col-span-7 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 p-3 flex flex-col justify-between min-w-0">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total spend:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        ${(gcpSummary?.activeSpendTotal || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500 dark:text-slate-400 font-medium">Total budget:</span>
                      <span className="font-extrabold text-sm text-slate-900 dark:text-white">
                        ${(gcpSummary?.sumBudgetLimits || gcpSummary?.spendUnderBudget || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}
                      </span>
                    </div>
                  </div>

                  <div className="mt-2 pt-1.5 border-t border-slate-200/60 dark:border-slate-700/60">
                    <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400 mb-1">
                      <span>
                        {gcpSummary && (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget) > 0
                          ? Math.round(((gcpSummary.activeSpendTotal || 0) / (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget)) * 100)
                          : 0}
                        % of budget utilized
                      </span>
                      <span
                        className={
                          gcpSummary &&
                          (gcpSummary.activeSpendTotal || 0) >
                            (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget || 0)
                            ? "text-rose-600 font-semibold"
                            : "text-emerald-600 font-semibold"
                        }
                      >
                        {gcpSummary &&
                        (gcpSummary.activeSpendTotal || 0) >
                          (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget || 0)
                          ? "Exceeded"
                          : "Under limit"}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          gcpSummary &&
                          (gcpSummary.activeSpendTotal || 0) >
                            (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget || 0)
                            ? "bg-rose-500"
                            : "bg-emerald-500"
                        }`}
                        style={{
                          width: `${Math.min(
                            100,
                            gcpSummary &&
                              (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget) > 0
                              ? Math.round(
                                  ((gcpSummary.activeSpendTotal || 0) /
                                    (gcpSummary.sumBudgetLimits || gcpSummary.spendUnderBudget)) *
                                    100
                                )
                              : 0
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Side-by-Side: Top 10 by Spend & Top 10 Exceeded */}
              <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2 gap-3.5 overflow-hidden">
                <TopSpendTable
                  title="Top 10 Projects by Spend"
                  items={top10GcpSpend}
                  currency="$"
                  page={pageGcpSpend}
                  onPageChange={setPageGcpSpend}
                  emptyText="No GCP projects found"
                />
                <TopExceededTable
                  title="Top 10 Projects Exceeding Budget"
                  items={top10GcpExceeded}
                  currency="$"
                  page={pageGcpExceeded}
                  onPageChange={setPageGcpExceeded}
                  emptyText="No projects exceeding budget limits"
                  onSelect={isAdmin ? setSelectedExceeded : undefined}
                />
              </div>
            </div>
          </div>
          </div>

          {/* ================================================================= */}
          {/* UNIFIED MULTI-CLOUD MANUAL BUDGET ALERTS & INSTANT EMAILS         */}
          {/* ================================================================= */}
          {isAdmin && (() => {
            const rows = [...allAwsExceeded, ...allAzureExceeded, ...allGcpExceeded].sort(
              (a, b) => (b.spend - Number(b.budgetLimit || 0)) - (a.spend - Number(a.budgetLimit || 0))
            );
            return (
              <div id="all-over-budget" className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 mb-6 scroll-mt-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 text-rose-500" />
                    <span className="text-sm font-bold">Action Items</span>
                  </div>
                  <Badge variant="outline" className="text-[10px] font-semibold text-rose-600 bg-rose-50 border-rose-300">
                    {rows.length} over budget
                  </Badge>
                </div>
                {rows.length === 0 ? (
                  <div className="text-xs text-muted-foreground py-6 text-center">No accounts are over budget.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground border-b">
                          <th className="py-2 px-3">Cloud</th>
                          <th className="py-2 px-3">Account</th>
                          <th className="py-2 px-3">Owner</th>
                          <th className="py-2 px-3 text-right">Spend</th>
                          <th className="py-2 px-3 text-right">Budget</th>
                          <th className="py-2 px-3 text-right">Over By</th>
                          <th className="py-2 px-3 text-right">Used</th>
                          <th className="py-2 px-3">Note</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => {
                          const limit = Number(r.budgetLimit || 0);
                          const note = exceededNotes[exceededKey(r)];
                          const fmtN = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
                          return (
                            <tr
                              key={exceededKey(r)}
                              className={`border-b last:border-0 cursor-pointer ${
                                resolvedItems[exceededKey(r)]
                                  ? "bg-emerald-50 dark:bg-emerald-950/30 hover:bg-emerald-100/70"
                                  : "hover:bg-rose-50/60 dark:hover:bg-rose-950/20"
                              }`}
                              onClick={() => setSelectedExceeded(r)}
                            >
                              <td className="py-2 px-3 font-semibold uppercase">{r.provider}</td>
                              <td className="py-2 px-3">
                                <div className="font-semibold">{r.name}</div>
                                <div className="text-[10px] font-mono text-muted-foreground">{r.id}</div>
                              </td>
                              <td className="py-2 px-3">{r.owner?.name || "Unassigned"}</td>
                              <td className="py-2 px-3 text-right font-mono">{fmtN(r.spend)}</td>
                              <td className="py-2 px-3 text-right font-mono">{fmtN(limit)}</td>
                              <td className="py-2 px-3 text-right font-mono text-rose-600 font-semibold">{fmtN(r.spend - limit)}</td>
                              <td className="py-2 px-3 text-right font-mono font-bold text-rose-600">{r.utilizationPct}%</td>
                              <td className="py-2 px-3 max-w-[200px] truncate text-muted-foreground" title={note || ""}>
                                {resolvedItems[exceededKey(r)] && (
                                  <span className="mr-1.5 inline-block rounded border border-emerald-400 bg-emerald-100 px-1.5 text-[9px] font-bold text-emerald-700">
                                    GREEN
                                  </span>
                                )}
                                {note || "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })()}

          <ManualBudgetAlertsSection defaultProvider="all" />
        </main>

        {/* Admin Requests Modal */}
        {isAdmin && selectedExceeded && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            onClick={() => setSelectedExceeded(null)}
          >
            <div
              className="w-full max-w-md rounded-lg bg-background border shadow-xl p-5 space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-semibold text-sm">{selectedExceeded.name}</h3>
                  <p className="text-[11px] font-mono text-muted-foreground">
                    {(selectedExceeded.provider || "").toUpperCase()} · {selectedExceeded.id || "—"}
                  </p>
                </div>
                <button className="text-muted-foreground hover:text-foreground text-lg leading-none" onClick={() => setSelectedExceeded(null)}>
                  ×
                </button>
              </div>
              <div className="rounded-md border border-rose-300 bg-rose-50 dark:bg-rose-950/30 p-3 text-xs flex justify-between">
                <span>Over budget ({selectedExceeded.utilizationPct}%)</span>
                <span className="font-mono font-semibold">
                  ${Number(selectedExceeded.spend || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} / ${Number(selectedExceeded.budgetLimit || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}
                </span>
              </div>
              <div className="text-xs space-y-1">
                <div className="font-semibold uppercase tracking-wider text-muted-foreground text-[10px]">Owner details</div>
                <div><span className="text-muted-foreground">Name: </span>{selectedExceeded.owner?.name || "Unassigned"}</div>
                <div><span className="text-muted-foreground">Email: </span>{selectedExceeded.owner?.email || "N/A"}</div>
                <div><span className="text-muted-foreground">WBS Code: </span>{selectedExceeded.owner?.wbs || "N/A"}</div>
              </div>
              <div className="space-y-1.5">
                <label className="font-semibold uppercase tracking-wider text-muted-foreground text-[10px]">Note</label>
                <textarea
                  className="w-full rounded-md border bg-background p-2 text-xs min-h-[80px]"
                  placeholder="e.g. Contacted owner, trying to fix"
                  value={exceededNotes[exceededKey(selectedExceeded)] || ""}
                  onChange={(e) => updateExceededNote(exceededKey(selectedExceeded), e.target.value)}
                />
                <div className="flex justify-between items-center">
                  <span className="text-[10px] text-muted-foreground">Saved automatically</span>
                  {resolvedItems[exceededKey(selectedExceeded)] ? (
                    <button
                      className="text-xs px-3 py-1 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50"
                      onClick={() => setResolved(exceededKey(selectedExceeded), false)}
                    >
                      Reopen
                    </button>
                  ) : (
                    <button
                      className="text-xs px-3 py-1 rounded-md border border-emerald-500 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"
                      disabled={!exceededNotes[exceededKey(selectedExceeded)]?.trim()}
                      title="Write a note first"
                      onClick={() => {
                        setResolved(exceededKey(selectedExceeded), true);
                        setSelectedExceeded(null);
                      }}
                    >
                      Turn to Green
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Admin Requests Modal */}
        <AdminRequestsModal
          isOpen={isAdminRequestsOpen}
          onClose={() => setIsAdminRequestsOpen(false)}
        />
      </div>
    </TooltipProvider>
  );
}
