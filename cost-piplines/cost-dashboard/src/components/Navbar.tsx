import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { BarChart3, Layers, LayoutGrid, Boxes, Clock } from "lucide-react";
import {
    useDataFreshness,
    formatFreshnessShort,
    formatFreshnessFull,
} from "@/lib/useDataFreshness";

export type Provider = "aws" | "azure" | "gcp";

export interface AccountOption {
    id: string;
    name: string;
    path: string;
    accountId?: string;
    accountName?: string;
}

export type AwsAccountOption = AccountOption;
export type AzureAccountOption = AccountOption;
export type GcpProjectOption = AccountOption;

export interface NavbarProps {
    months?: string[];
    selectedMonth?: string;
    onMonthChange?: (month: string) => void;
    activeProvider?: Provider;
    onProviderChange?: (provider: Provider) => void;
    awsAccounts?: AccountOption[];
    selectedAwsAccount?: string;
    onAwsAccountChange?: (accountId: string) => void;
    azureAccounts?: AccountOption[];
    selectedAzureAccount?: string;
    onAzureAccountChange?: (accountId: string) => void;
}

export function Navbar({
    activeProvider = "aws",
    onProviderChange = () => { },
    selectedAwsAccount,
}: NavbarProps) {
    const location = useLocation();
    const navigate = useNavigate();
    const { freshness } = useDataFreshness();
    const isLinkedAccounts = location.pathname.startsWith("/linked-accounts");
    const isSubscriptions = location.pathname.startsWith("/azure/subscriptions") || location.pathname.startsWith("/azure/linked-accounts");
    const isGcpProjects = location.pathname.startsWith("/gcp/projects");
    const isInventory = location.pathname.startsWith("/inventory") || location.pathname.startsWith("/resources");
    const isOverview =
        location.pathname === "/aws" ||
        location.pathname === "/dashboard" ||
        location.pathname === "/azure" ||
        location.pathname === "/gcp";

    const handleProviderToggle = (v: Provider) => {
        onProviderChange(v);
        if (v === "azure") {
            if (isLinkedAccounts || isGcpProjects) {
                navigate("/azure/subscriptions");
            } else {
                navigate("/azure");
            }
        } else if (v === "aws") {
            if (isSubscriptions || isGcpProjects) {
                navigate("/linked-accounts");
            } else {
                navigate("/aws");
            }
        } else if (v === "gcp") {
            if (isLinkedAccounts || isSubscriptions) {
                navigate("/gcp/projects");
            } else {
                navigate("/gcp");
            }
        }
    };

    return (
        <header className="sticky top-0 z-40 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 px-6 py-3 backdrop-blur shadow-xs">
            {/* Title & Navigation Tabs */}
            <div className="flex items-center gap-8">
                <div>
                    <div className="flex items-center gap-2.5">
                        <Link
                            to="/"
                            className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                            title="Back to Multi-Cloud Overview"
                        >
                            Cloud Cost Intelligence
                        </Link>
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                            {isInventory
                                ? "Multi-Cloud Resource Inventory"
                                : activeProvider === "aws"
                                ? "AWS Cost Analytics"
                                : activeProvider === "azure"
                                ? "Azure Cost Analytics · Coforge Limited (EnterpriseMaster-PROD-GBL)"
                                : "GCP Cost & BigQuery Analytics"}
                        </p>
                        {freshness && !isInventory && (() => {
                            if (activeProvider === "aws") {
                                const acc = selectedAwsAccount ? freshness.aws.accounts[selectedAwsAccount] : undefined;
                                const ts = acc?.lastUpdatedAt || freshness.aws.lastUpdatedAt;
                                return (
                                    <span
                                        className="inline-flex items-center gap-1 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800 px-2 py-0.5 text-[10px] font-medium font-mono text-amber-700 dark:text-amber-300"
                                        title={`AWS · ${freshness.aws.schedule}\nLast updated: ${formatFreshnessFull(ts)}`}
                                    >
                                        <Clock className="w-2.5 h-2.5" />
                                        {ts ? formatFreshnessShort(ts) : "Daily midnight sync"}
                                    </span>
                                );
                            }
                            if (activeProvider === "azure") {
                                const ts = freshness.azure.lastUpdatedAt;
                                const tip = [
                                    `Azure · ${freshness.azure.schedule}`,
                                    `Cost report: ${formatFreshnessFull(freshness.azure.costReportAt)}`,
                                    `FOCUS ingestion: ${formatFreshnessFull(freshness.azure.ingestionAt)}`,
                                    `Budgets sync: ${formatFreshnessFull(freshness.azure.budgetsSyncedAt)}`,
                                ].join("\n");
                                return (
                                    <span
                                        className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/40 border border-sky-200/80 dark:border-sky-800 px-2 py-0.5 text-[10px] font-medium font-mono text-sky-700 dark:text-sky-300"
                                        title={tip}
                                    >
                                        <Clock className="w-2.5 h-2.5" />
                                        {ts ? formatFreshnessShort(ts) : "Daily midnight sync"}
                                    </span>
                                );
                            }
                            const gcp = freshness.gcp;
                            const dataTs = gcp.latestExportAt || gcp.latestUsageAt;
                            const isLive = gcp.mode !== "demo";
                            const tip = [
                                `GCP · ${gcp.schedule}`,
                                `Latest billing export: ${formatFreshnessFull(gcp.latestExportAt)}`,
                                `Latest usage record: ${formatFreshnessFull(gcp.latestUsageAt)}`,
                                `Checked: ${formatFreshnessFull(gcp.queriedAt)}`,
                            ].join("\n");
                            return (
                                <span
                                    className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                                    title={tip}
                                >
                                    <span className={`h-1.5 w-1.5 rounded-full ${isLive ? "bg-emerald-500" : "bg-amber-400"}`} />
                                    {isLive
                                        ? dataTs
                                            ? `Live BigQuery · Data thru ${formatFreshnessShort(dataTs)}`
                                            : "Live BigQuery (real-time)"
                                        : "Demo dataset"}
                                </span>
                            );
                        })()}
                    </div>
                </div>

                {/* Main Navigation Links */}
                {activeProvider === "aws" ? (
                    <nav className="hidden sm:flex items-center gap-1 bg-slate-100 dark:bg-slate-800/60 p-1 rounded-lg border border-slate-200/80 dark:border-slate-700/80">
                        <Link
                            to="/"
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-all"
                        >
                            <LayoutGrid className="w-3.5 h-3.5" />
                            Multi-Cloud
                        </Link>
                        <Link
                            to="/aws"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isOverview
                                    ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <BarChart3 className="w-3.5 h-3.5" />
                            Overview
                        </Link>
                        <Link
                            to="/linked-accounts"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isLinkedAccounts
                                    ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Layers className="w-3.5 h-3.5" />
                            Linked Accounts
                        </Link>
                        <Link
                            to="/inventory"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isInventory
                                    ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Boxes className="w-3.5 h-3.5" />
                            Inventory
                        </Link>
                    </nav>
                ) : activeProvider === "azure" ? (
                    <nav className="hidden sm:flex items-center gap-1 bg-slate-100 dark:bg-slate-800/60 p-1 rounded-lg border border-slate-200/80 dark:border-slate-700/80">
                        <Link
                            to="/"
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-all"
                        >
                            <LayoutGrid className="w-3.5 h-3.5" />
                            Multi-Cloud
                        </Link>
                        <Link
                            to="/azure"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isOverview
                                    ? "bg-white dark:bg-slate-900 text-sky-600 dark:text-sky-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <BarChart3 className="w-3.5 h-3.5" />
                            Overview
                        </Link>
                        <Link
                            to="/azure/subscriptions"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isSubscriptions
                                    ? "bg-white dark:bg-slate-900 text-sky-600 dark:text-sky-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Layers className="w-3.5 h-3.5" />
                            Subscriptions
                        </Link>
                        <Link
                            to="/inventory"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isInventory
                                    ? "bg-white dark:bg-slate-900 text-sky-600 dark:text-sky-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Boxes className="w-3.5 h-3.5" />
                            Inventory
                        </Link>
                    </nav>
                ) : (
                    <nav className="hidden sm:flex items-center gap-1 bg-slate-100 dark:bg-slate-800/60 p-1 rounded-lg border border-slate-200/80 dark:border-slate-700/80">
                        <Link
                            to="/"
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-all"
                        >
                            <LayoutGrid className="w-3.5 h-3.5" />
                            Multi-Cloud
                        </Link>
                        <Link
                            to="/gcp"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isOverview
                                    ? "bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <BarChart3 className="w-3.5 h-3.5" />
                            Overview
                        </Link>
                        <Link
                            to="/gcp/projects"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isGcpProjects
                                    ? "bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Layers className="w-3.5 h-3.5" />
                            Projects
                        </Link>
                        <Link
                            to="/inventory"
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                                isInventory
                                    ? "bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                            }`}
                        >
                            <Boxes className="w-3.5 h-3.5" />
                            Inventory
                        </Link>
                    </nav>
                )}
            </div>

            {/* Right Controls: 3-Way Cloud Toggle (AWS | Azure | GCP) */}
            {!isInventory && (
                <div className="flex items-center gap-4">
                    <Tabs
                        value={activeProvider}
                        onValueChange={(v) => handleProviderToggle(v as Provider)}
                        className="w-auto"
                    >
                        <TabsList className="bg-slate-100 dark:bg-slate-800 p-1 rounded-lg border border-slate-200 dark:border-slate-700">
                            <TabsTrigger
                                value="aws"
                                className="px-3.5 py-1.5 text-xs font-semibold data-[state=active]:bg-white data-[state=active]:text-indigo-600 data-[state=active]:shadow-xs dark:data-[state=active]:bg-slate-900 dark:data-[state=active]:text-indigo-400 rounded-md transition-all cursor-pointer"
                            >
                                AWS
                            </TabsTrigger>

                            <TabsTrigger
                                value="azure"
                                className="px-3.5 py-1.5 text-xs font-semibold data-[state=active]:bg-white data-[state=active]:text-sky-600 data-[state=active]:shadow-xs dark:data-[state=active]:bg-slate-900 dark:data-[state=active]:text-sky-400 rounded-md transition-all cursor-pointer"
                            >
                                Azure
                            </TabsTrigger>

                            <TabsTrigger
                                value="gcp"
                                className="px-3.5 py-1.5 text-xs font-semibold data-[state=active]:bg-white data-[state=active]:text-blue-600 data-[state=active]:shadow-xs dark:data-[state=active]:bg-slate-900 dark:data-[state=active]:text-blue-400 rounded-md transition-all cursor-pointer"
                            >
                                GCP
                            </TabsTrigger>
                        </TabsList>
                    </Tabs>
                </div>
            )}
        </header>
    );
}


