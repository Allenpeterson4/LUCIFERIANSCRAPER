import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  AlertCircle,
  BarChart3,
  CreditCard,
  ChevronLeft,
  ChevronRight,
  Coins,
  Database,
  Download,
  LayoutDashboard,
  LifeBuoy,
  Loader2,
  LogOut,
  MapPinned,
  Menu,
  Moon,
  RefreshCw,
  Save,
  Search,
  Settings,
  Sun,
  Upload,
  UserRound,
  Users,
  Wallet,
  X,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { useBranding } from "@/lib/use-branding";
import { LoadingScreen } from "@/components/LoadingScreen";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { BrandMark } from "@/components/BrandMark";
import { AdminCreditManagementPage } from "@/components/AdminCreditManagementPage";
import { AdminPaymentGatewaysPage } from "@/components/AdminPaymentGatewaysPage";

interface AdminUser {
  id: string;
  email: string | undefined;
  created_at: string;
  last_sign_in_at?: string;
  roles: string[];
  credit_balance: { daily_remaining: number; purchased_credits: number; subscription_remaining: number; subscription_expires_at: string | null; daily_reset_date: string } | null;
}

interface Overview {
  counts: Record<string, number>;
  system_settings: GlobalSettings;
  wallet_funding_settings: WalletFundingSettings | null;
  search_services: SearchServices;
  users: AdminUser[];
  recent_runs: Array<{ id: string; user_id: string; domain: string; status: string; total_emails: number; created_at: string }>;
  audit_log: Array<{ id: string; actor_id: string | null; target_user_id: string | null; action: string; created_at: string }>;
}

interface WalletFundingSettings {
  bank_name: string;
  account_number: string;
  account_name: string;
}

interface ManualDeposit {
  reference: string;
  user_id: string;
  user_email: string;
  amount_minor: number;
  currency: string;
  credits: number;
  created_at: string;
  proof_url: string | null;
}

interface SearchServices {
  google_maps_api_key: boolean;
  google_cse_api_key: boolean;
  google_cse_id: boolean;
  google_maps_api_key_source: "database" | "environment" | "none";
  google_cse_api_key_source: "database" | "environment" | "none";
  google_cse_id_source: "database" | "environment" | "none";
}

type SearchKeyName = "google_maps_api_key" | "google_cse_api_key" | "google_cse_id";

interface GlobalSettings {
  allow_signups: boolean;
  maintenance_mode: boolean;
  max_domains_per_run: number;
  daily_free_credits: number;
  web_search_enabled: boolean;
}

interface AdminContact {
  id: string;
  user_id: string;
  email: string;
  domain: string | null;
  source_run_id: string | null;
  verification_status: string | null;
  last_seen_at: string;
  last_sent_at: string | null;
  suppressed_at: string | null;
}

interface AdminUserHistory {
  email_runs: Array<Record<string, unknown>>;
  email_results: Array<Record<string, unknown>>;
  domain_runs: Array<Record<string, unknown>>;
  domain_results: Array<Record<string, unknown>>;
  map_searches: Array<Record<string, unknown>>;
  verifier_runs: Array<Record<string, unknown>>;
  verifier_results: Array<Record<string, unknown>>;
  campaigns: Array<Record<string, unknown>>;
  saved_messages: Array<Record<string, unknown>>;
  message_threads: Array<Record<string, unknown>>;
  message_replies: Array<Record<string, unknown>>;
  smtp_accounts: Array<Record<string, unknown>>;
  smtp_attempts: Array<Record<string, unknown>>;
  subscriptions: Array<Record<string, unknown>>;
  wallet_payments: Array<Record<string, unknown>>;
  credit_transactions: Array<Record<string, unknown>>;
  credit_account: Record<string, unknown> | null;
}

interface AdminUserProfileSummary {
  scrape_jobs: number;
  domain_scrapes: number;
  domain_results: number;
  domain_searches: number;
  contacts: number;
  messages_sent: number;
  delivered_messages: number;
  failed_messages: number;
  active_subscriptions: number;
  plan_credits: number;
  daily_credits: number;
  wallet_credits: number;
  daily_reset_date: string | null;
}

interface AdminDomainRecord {
  id: string;
  user_id: string;
  run_id: string;
  domain: string | null;
  status?: string;
  name?: string | null;
  category?: string | null;
  source_page_url?: string | null;
  created_at: string;
}

interface AdminGeneralDataCounts {
  scraped_domains: number;
  parsed_domains: number;
  contacts: number;
  email_jobs: number;
  domain_jobs: number;
  campaigns: number;
  templates: number;
}

type AdminGeneralRecord = Record<string, unknown> & {
  id: string;
  user_id: string;
  created_at: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function adminOverviewCacheKey(userId: string): string {
  return `netvantage-admin-overview-v1:${userId}`;
}

function adminContactsCacheKey(userId: string, query: string, page: number): string {
  return `netvantage-admin-contacts-v1:${userId}:${page}:${encodeURIComponent(query.trim())}`;
}

function adminDomainsCacheKey(userId: string, source: string, query: string, page: number): string {
  return `netvantage-admin-domains-v1:${userId}:${source}:${page}:${encodeURIComponent(query.trim())}`;
}

function adminUserHistoryCacheKey(adminId: string, userId: string): string {
  return `netvantage-admin-user-history-v1:${adminId}:${userId}`;
}

function isAdminContact(value: unknown): value is AdminContact {
  return isRecord(value) && isString(value.id) && isString(value.user_id) &&
    isString(value.email) && (isString(value.domain) || value.domain === null) &&
    (isString(value.source_run_id) || value.source_run_id === null) &&
    (isString(value.verification_status) || value.verification_status === null) &&
    isString(value.last_seen_at) &&
    (isString(value.last_sent_at) || value.last_sent_at === null) &&
    (isString(value.suppressed_at) || value.suppressed_at === null);
}

function isAdminDomainRecord(value: unknown): value is AdminDomainRecord {
  return isRecord(value) && isString(value.id) && isString(value.user_id) &&
    isString(value.run_id) && (isString(value.domain) || value.domain === null) &&
    (value.status === undefined || isString(value.status)) &&
    (value.name === undefined || isString(value.name) || value.name === null) &&
    (value.category === undefined || isString(value.category) || value.category === null) &&
    (value.source_page_url === undefined || isString(value.source_page_url) || value.source_page_url === null) &&
    isString(value.created_at);
}

function isAdminGeneralRecord(value: unknown): value is AdminGeneralRecord {
  return isRecord(value) && isString(value.id) && isString(value.user_id) && isString(value.created_at);
}

function isAdminUserHistory(value: unknown): value is AdminUserHistory {
  if (!isRecord(value)) return false;
  const arrayFields: Array<keyof AdminUserHistory> = [
    "email_runs", "email_results", "domain_runs", "domain_results", "map_searches",
    "verifier_runs", "verifier_results", "campaigns", "saved_messages", "message_threads",
    "message_replies", "smtp_accounts", "smtp_attempts", "subscriptions", "wallet_payments",
    "credit_transactions",
  ];
  return arrayFields.every((field) => Array.isArray(value[field]) && (value[field] as unknown[]).every(isRecord)) &&
    (value.credit_account === null || isRecord(value.credit_account));
}

function isAdminUserProfileSummary(value: unknown): value is AdminUserProfileSummary {
  if (!isRecord(value)) return false;
  const numericFields: Array<keyof AdminUserProfileSummary> = [
    "scrape_jobs", "domain_scrapes", "domain_results", "domain_searches", "contacts",
    "messages_sent", "delivered_messages", "failed_messages", "active_subscriptions",
    "plan_credits", "daily_credits", "wallet_credits",
  ];
  return numericFields.every((field) => isNumber(value[field])) &&
    isNullableString(value.daily_reset_date);
}

function readAdminUserHistoryCache(adminId: string | undefined, userId: string): AdminUserHistory | null {
  if (!adminId) return null;
  try {
    const raw = localStorage.getItem(adminUserHistoryCacheKey(adminId, userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isAdminUserHistory(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function readAdminRowsCache<T>(
  key: string,
  userId: string,
  isRow: (value: unknown) => value is T,
): { rows: T[]; total: number } | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== 1 || value.userId !== userId ||
        !isNumber(value.total) || !Array.isArray(value.rows) || !value.rows.every(isRow)) return null;
    return { rows: value.rows, total: value.total };
  } catch {
    return null;
  }
}

function isOverview(value: unknown): value is Overview {
  if (!isRecord(value) || !isRecord(value.counts) || !Object.values(value.counts).every(isNumber)) return false;
  if (!isRecord(value.system_settings) ||
      typeof value.system_settings.allow_signups !== "boolean" ||
      typeof value.system_settings.maintenance_mode !== "boolean" ||
      !isNumber(value.system_settings.max_domains_per_run) ||
      !isNumber(value.system_settings.daily_free_credits) ||
      typeof value.system_settings.web_search_enabled !== "boolean") return false;
  if (value.wallet_funding_settings !== null &&
      (!isRecord(value.wallet_funding_settings) ||
       !isString(value.wallet_funding_settings.bank_name) ||
       !isString(value.wallet_funding_settings.account_number) ||
       !isString(value.wallet_funding_settings.account_name))) return false;
  if (!isRecord(value.search_services)) return false;
  const searchServices = value.search_services;
  if (!["google_maps_api_key", "google_cse_api_key", "google_cse_id"].every((key) => typeof searchServices[key] === "boolean") ||
      !["google_maps_api_key_source", "google_cse_api_key_source", "google_cse_id_source"].every((key) =>
        ["database", "environment", "none"].includes(String(searchServices[key])))) return false;
  if (!Array.isArray(value.users) || !value.users.every((user) =>
    isRecord(user) && isString(user.id) && isString(user.created_at) &&
    Array.isArray(user.roles) && user.roles.every(isString) &&
    (user.email === undefined || isString(user.email)) &&
    (user.last_sign_in_at === undefined || isString(user.last_sign_in_at)) &&
    (user.credit_balance === null ||
      (isRecord(user.credit_balance) &&
       isNumber(user.credit_balance.daily_remaining) &&
       isNumber(user.credit_balance.purchased_credits) &&
       isNumber(user.credit_balance.subscription_remaining) &&
       isNullableString(user.credit_balance.subscription_expires_at) &&
       isString(user.credit_balance.daily_reset_date))))) return false;
  if (!Array.isArray(value.recent_runs) || !value.recent_runs.every((run) =>
    isRecord(run) && isString(run.id) && isString(run.user_id) && isString(run.domain) &&
    isString(run.status) && isNumber(run.total_emails) && isString(run.created_at))) return false;
  return Array.isArray(value.audit_log) && value.audit_log.every((entry) =>
    isRecord(entry) && isString(entry.id) &&
    isNullableString(entry.actor_id) && isNullableString(entry.target_user_id) &&
    isString(entry.action) && isString(entry.created_at));
}

function readAdminOverviewCache(userId: string | undefined): Overview | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(adminOverviewCacheKey(userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== 1 || value.userId !== userId || !isOverview(value.overview)) return null;
    return value.overview;
  } catch {
    return null;
  }
}

function adminHistoryTitle(record: Record<string, unknown>): string {
  for (const key of ["domain", "query", "source_url", "subject", "host", "from_email", "reference", "transaction_type"]) {
    if (typeof record[key] === "string" && record[key]) return record[key] as string;
  }
  return "History record";
}

function adminHistoryDetail(record: Record<string, unknown>): string {
  const values = ["status", "source_type", "total_emails", "total_domains", "total_sent", "total_failed", "attempts", "sent_attempts", "failed_attempts", "throttled_attempts", "result_count", "mail_enabled_count", "invalid_count", "duplicate_count"]
    .map((key) => record[key])
    .filter((value): value is string | number => typeof value === "string" || typeof value === "number");
  if (Array.isArray(record.emails)) values.push(`${record.emails.length} extracted emails`);
  return values.map(String).join(" · ") || "Account activity";
}

function downloadAdminCsv(filename: string, rows: string[][]): void {
  const csv = rows.map((row) => row.map((value) => `"${value.replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

const overviewMetricKeys = [
  "scraping_runs",
  "scrape_results",
  "domain_parsing_runs",
  "domain_parse_results",
  "email_contacts",
  "email_lists",
  "email_list_contacts",
  "email_delivery_log",
  "email_messages",
  "campaign_queue",
  "discovery_searches",
  "user_roles",
  "admin_audit_log",
  "user_credit_accounts",
  "user_credit_transactions",
  "wallet_payments",
  "credit_subscriptions",
] as const;

const ADMIN_SECTION_STORAGE_KEY = "netvantage-admin-section-v1";
const ADMIN_SECTION_IDS = new Set([
  "overview", "users", "general-data", "site-settings", "maps-settings", "credit-management", "payment-gateways", "support",
]);

function sectionFromAdminPath(pathname: string): string | null {
  const section = pathname.replace(/^\/admin\/?/, "").split("/")[0];
  return ADMIN_SECTION_IDS.has(section) ? section : null;
}

function initialAdminSection(): string {
  const fromPath = sectionFromAdminPath(window.location.pathname);
  if (fromPath) return fromPath;
  try {
    const stored = localStorage.getItem(ADMIN_SECTION_STORAGE_KEY);
    return stored && ADMIN_SECTION_IDS.has(stored) ? stored : "overview";
  } catch {
    return "overview";
  }
}

const countLabels: Record<string, string> = {
  scraping_runs: "Scrape jobs",
  scrape_results: "Domain results",
  domain_parsing_runs: "Domain searches",
  domain_parse_results: "Parsed domains",
  email_contacts: "Contacts",
  email_lists: "Saved lists",
  email_list_contacts: "List memberships",
  email_delivery_log: "Delivery records",
  email_messages: "Message templates",
  campaign_queue: "Campaigns",
  discovery_searches: "Discovery searches",
  user_roles: "Assigned roles",
  admin_audit_log: "Admin actions",
  user_credit_accounts: "user_credit_accounts",
  user_credit_transactions: "user_credit_transactions",
  wallet_payments: "wallet_payments",
  credit_subscriptions: "Credit subscriptions",
};

function ProfileRecordList({ records, emptyLabel }: {
  records: Array<Record<string, unknown>>;
  emptyLabel: string;
}) {
  if (records.length === 0) return <p className="p-4 text-sm text-neutral-500">{emptyLabel}</p>;
  return <div className="max-h-96 divide-y divide-neutral-100 overflow-y-auto">
    {records.map((record, index) => (
      <article key={String(record.id ?? `${emptyLabel}-${index}`)} className="min-w-0 px-4 py-3">
        <p className="truncate text-sm font-medium">{adminHistoryTitle(record)}</p>
        <p className="mt-1 truncate text-xs text-neutral-500">{adminHistoryDetail(record)}</p>
        {typeof record.created_at === "string" && <time className="mt-1 block text-xs text-neutral-400">{new Date(record.created_at).toLocaleString()}</time>}
      </article>
    ))}
  </div>;
}

function AdminUserDetailProfile({
  targetUser,
  currentAdminId,
  history,
  historyLoading,
  grantAmount,
  onBack,
  onGrant,
  onSetRole,
}: {
  targetUser: AdminUser;
  currentAdminId: string | undefined;
  history: AdminUserHistory | undefined;
  historyLoading: boolean;
  grantAmount: number;
  onBack: () => void;
  onGrant: (target: AdminUser) => Promise<void>;
  onSetRole: (target: AdminUser, role: "admin" | "user") => Promise<void>;
}) {
  const [summary, setSummary] = useState<AdminUserProfileSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [contacts, setContacts] = useState<AdminContact[]>([]);
  const [contactTotal, setContactTotal] = useState(0);
  const [contactQuery, setContactQuery] = useState("");
  const [contactPage, setContactPage] = useState(0);
  const [contactsLoading, setContactsLoading] = useState(true);
  const [summaryError, setSummaryError] = useState("");
  const [contactsError, setContactsError] = useState("");
  const [granting, setGranting] = useState(false);
  const [changingRole, setChangingRole] = useState(false);

  const loadSummary = useCallback(async () => {
    setSummaryLoading(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "user_profile_summary", user_id: targetUser.id },
    });
    setSummaryLoading(false);
    if (invokeError || data?.error) {
      setSummaryError(data?.error ?? invokeError?.message ?? "Could not load this user's summary.");
      return;
    }
    if (!isAdminUserProfileSummary(data?.summary)) {
      setSummaryError("The user summary response was incomplete and could not be displayed.");
      return;
    }
    setSummary(data.summary);
    setSummaryError("");
  }, [targetUser.id]);

  const loadUserContacts = useCallback(async () => {
    setContactsLoading(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: {
        action: "user_contacts",
        user_id: targetUser.id,
        query: contactQuery,
        page: contactPage,
      },
    });
    setContactsLoading(false);
    if (invokeError || data?.error) {
      setContactsError(data?.error ?? invokeError?.message ?? "Could not load this user's contacts.");
      return;
    }
    if (!Array.isArray(data?.contacts) || !data.contacts.every(isAdminContact) ||
        !isNumber(data.total)) {
      setContactsError("The user contacts response was incomplete and could not be displayed.");
      return;
    }
    setContacts(data.contacts);
    setContactTotal(data.total);
    setContactsError("");
  }, [contactPage, contactQuery, targetUser.id]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    void loadUserContacts();
  }, [loadUserContacts]);

  const activityRecords = useMemo(() => [
    ...(history?.email_runs ?? []).map((record): Record<string, unknown> & { activity_type: string } => ({ ...record, activity_type: "Email scrape" })),
    ...(history?.domain_runs ?? []).map((record): Record<string, unknown> & { activity_type: string } => ({ ...record, activity_type: "Domain scrape" })),
  ].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))), [history]);

  const summaryCards = [
    ["Total scrape jobs", summary?.scrape_jobs],
    ["Recent scrape jobs", history?.email_runs.length],
    ["Domain scrapes", summary?.domain_scrapes],
    ["Domain results", summary?.domain_results],
    ["Recent domain scrapes", history?.domain_runs.length],
    ["Domain searches", summary?.domain_searches],
    ["Extracted contacts", summary?.contacts],
    ["Messages sent", summary?.messages_sent],
    ["Delivered messages", summary?.delivered_messages],
    ["Undelivered / failed", summary?.failed_messages],
    ["Active subscriptions", summary?.active_subscriptions],
  ] as const;

  const onGrantCredits = async () => {
    setGranting(true);
    await onGrant(targetUser);
    setGranting(false);
    await loadSummary();
  };

  const onToggleRole = async () => {
    setChangingRole(true);
    await onSetRole(targetUser, targetUser.roles.includes("admin") ? "user" : "admin");
    setChangingRole(false);
  };

  return <div className="space-y-6">
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-3">
        <button type="button" onClick={onBack} className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm font-medium hover:bg-neutral-50">
          <ArrowLeft size={16} />Back to Users
        </button>
        <div className="min-w-0">
          <h2 className="truncate text-xl font-semibold">User Detail</h2>
          <p className="truncate text-sm text-neutral-500">{targetUser.email ?? "No email address"} · Joined {new Date(targetUser.created_at).toLocaleDateString()}</p>
        </div>
      </div>
    </header>

    {summaryError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{summaryError}</p>}

    <section aria-label="User summary" className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
      {summaryCards.map(([label, count]) => <article key={label} className="min-w-0 rounded-lg border border-neutral-200 bg-white p-4">
        <p className="text-xs text-neutral-500">{label}</p>
        <p className="mt-2 text-xl font-semibold">{summaryLoading && count === undefined ? "…" : count === undefined ? "—" : count.toLocaleString()}</p>
      </article>)}
      <article className="min-w-0 rounded-lg border border-neutral-200 bg-white p-4">
        <p className="text-xs text-neutral-500">Plan status</p>
        <p className="mt-2 text-base font-semibold">{summaryLoading ? "…" : summary ? summary.active_subscriptions > 0 ? "Active" : "No active plan" : "Unavailable"}</p>
      </article>
    </section>

    <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
      <header className="border-b border-neutral-200 p-4">
        <h3 className="font-semibold">Recent Activity &amp; Scrape Logs</h3>
        <p className="mt-1 text-xs text-neutral-500">Most recent email and domain scraping runs for this account.</p>
      </header>
      {historyLoading && !history ? <NetvantagePreloader statusText="Loading account activity..." /> : activityRecords.length > 0 ? <div className="divide-y divide-neutral-100">
        {activityRecords.map((record, index) => <article key={String(record.id ?? `activity-${index}`)} className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0"><p className="truncate text-sm font-medium">{String(record.activity_type)} · {adminHistoryTitle(record)}</p><p className="mt-1 truncate text-xs text-neutral-500">{adminHistoryDetail(record)}</p></div>
          <time className="shrink-0 text-xs text-neutral-500">{typeof record.created_at === "string" ? new Date(record.created_at).toLocaleString() : "Date unavailable"}</time>
        </article>)}
      </div> : <p className="p-4 text-sm text-neutral-500">{history ? "No scrape runs recorded." : "Account history is unavailable."}</p>}
    </section>

    <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4">
        <div><h3 className="font-semibold">Emails / Contacts</h3><p className="mt-1 text-xs text-neutral-500">{contactTotal.toLocaleString()} saved contacts belonging to this user.</p></div>
        <label className="relative block w-full sm:w-72">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
          <input value={contactQuery} onChange={(event) => { setContactQuery(event.target.value); setContactPage(0); }} placeholder="Search this user's contacts" className="w-full rounded-lg border border-neutral-200 py-2 pl-9 pr-3 text-sm" />
        </label>
      </header>
      {contactsError && <p role="alert" className="border-b border-red-200 bg-red-50 p-3 text-sm text-red-700">{contactsError}</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Email</th><th className="p-3">Domain</th><th className="p-3">Source run</th><th className="p-3">Last seen</th><th className="p-3">Status</th></tr></thead>
          <tbody className="divide-y divide-neutral-100">
            {contactsLoading && contacts.length === 0 ? <tr><td colSpan={5}><NetvantagePreloader statusText="Loading this user's contacts..." /></td></tr> : contacts.map((contact) => <tr key={contact.id}>
              <td className="p-3 font-mono">{contact.email}</td><td className="p-3">{contact.domain ?? "—"}</td><td className="p-3 font-mono text-xs">{contact.source_run_id ?? "—"}</td><td className="whitespace-nowrap p-3">{new Date(contact.last_seen_at).toLocaleDateString()}</td><td className="p-3">{contact.suppressed_at ? "Suppressed" : contact.last_sent_at ? "Previously sent" : "Available"}</td>
            </tr>)}
            {!contactsLoading && contacts.length === 0 && <tr><td colSpan={5} className="p-6 text-center text-neutral-500">No matching contacts for this user.</td></tr>}
          </tbody>
        </table>
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-200 p-3 text-xs text-neutral-500">
        <span>Page {contactPage + 1} of {Math.max(1, Math.ceil(contactTotal / 50))}</span>
        <div className="flex gap-2">
          <button type="button" disabled={contactPage === 0 || contactsLoading} onClick={() => setContactPage((page) => page - 1)} className="inline-flex items-center gap-1 rounded border border-neutral-200 px-2.5 py-1.5 disabled:opacity-40"><ChevronLeft size={14} />Previous</button>
          <button type="button" disabled={(contactPage + 1) * 50 >= contactTotal || contactsLoading} onClick={() => setContactPage((page) => page + 1)} className="inline-flex items-center gap-1 rounded border border-neutral-200 px-2.5 py-1.5 disabled:opacity-40">Next<ChevronRight size={14} /></button>
        </div>
      </footer>
    </section>

    <div className="grid gap-6 xl:grid-cols-2">
      <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
        <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Message Templates</h3><p className="mt-1 text-xs text-neutral-500">{history ? `${history.saved_messages.length.toLocaleString()} saved templates` : historyLoading ? "Loading templates…" : "Template count unavailable"}</p></header>
        {historyLoading && !history ? <NetvantagePreloader statusText="Loading user message templates..." /> : history ? <ProfileRecordList records={history.saved_messages} emptyLabel="No message templates saved." /> : <p className="p-4 text-sm text-neutral-500">Template history is unavailable.</p>}
      </section>
      <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
        <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Campaigns</h3><p className="mt-1 text-xs text-neutral-500">{history ? `${history.campaigns.length.toLocaleString()} saved campaigns` : historyLoading ? "Loading campaigns…" : "Campaign count unavailable"}</p></header>
        {historyLoading && !history ? <NetvantagePreloader statusText="Loading user campaigns..." /> : history ? <ProfileRecordList records={history.campaigns} emptyLabel="No campaigns saved." /> : <p className="p-4 text-sm text-neutral-500">Campaign history is unavailable.</p>}
      </section>
    </div>

    <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
      <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Subscriptions &amp; Credits</h3><p className="mt-1 text-xs text-neutral-500">Current balance, plan status, transaction history, and account controls.</p></header>
      <div className="grid gap-3 border-b border-neutral-100 p-4 sm:grid-cols-3">
        <article className="rounded-lg bg-neutral-50 p-3"><p className="text-xs text-neutral-500">Daily credits</p><p className="mt-1 font-semibold">{(summary?.daily_credits ?? targetUser.credit_balance?.daily_remaining ?? 0).toLocaleString()}</p><p className="mt-1 text-xs text-neutral-400">Reset {summary?.daily_reset_date ?? targetUser.credit_balance?.daily_reset_date ?? "unavailable"}</p></article>
        <article className="rounded-lg bg-neutral-50 p-3"><p className="text-xs text-neutral-500">Plan credits</p><p className="mt-1 font-semibold">{(summary?.plan_credits ?? targetUser.credit_balance?.subscription_remaining ?? 0).toLocaleString()}</p><p className="mt-1 text-xs text-neutral-400">{summary?.active_subscriptions ?? 0} active subscription(s)</p></article>
        <article className="rounded-lg bg-neutral-50 p-3"><p className="text-xs text-neutral-500">Wallet credits</p><p className="mt-1 font-semibold">{(summary?.wallet_credits ?? targetUser.credit_balance?.purchased_credits ?? 0).toLocaleString()}</p></article>
      </div>
      <div className="grid gap-4 p-4 lg:grid-cols-2">
        <div><h4 className="mb-2 text-sm font-semibold">Subscriptions</h4>{history ? <ProfileRecordList records={history.subscriptions} emptyLabel="No subscriptions recorded." /> : historyLoading ? <NetvantagePreloader statusText="Loading subscriptions..." /> : <p className="text-sm text-neutral-500">Subscription history is unavailable.</p>}</div>
        <div><h4 className="mb-2 text-sm font-semibold">Credit transactions &amp; wallet payments</h4>{history ? <ProfileRecordList records={[...history.credit_transactions, ...history.wallet_payments]} emptyLabel="No credit transactions or wallet payments recorded." /> : historyLoading ? <NetvantagePreloader statusText="Loading credit history..." /> : <p className="text-sm text-neutral-500">Transaction history is unavailable.</p>}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-neutral-200 p-4">
        <button type="button" onClick={() => void onGrantCredits()} disabled={!Number.isInteger(grantAmount) || grantAmount < 1 || granting} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
          {granting ? <Loader2 className="animate-spin" size={15} /> : <Coins size={15} />}Grant {grantAmount.toLocaleString()} credits
        </button>
        <button type="button" onClick={() => void onToggleRole()} disabled={targetUser.id === currentAdminId || changingRole} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium disabled:opacity-50">
          {changingRole ? "Updating…" : targetUser.roles.includes("admin") ? "Remove admin access" : "Make admin"}
        </button>
      </div>
    </section>
  </div>;
}

export function AdminDashboard({ onUnauthorized, startupPreloaderVisible }: {
  onUnauthorized: () => void;
  startupPreloaderVisible: boolean;
}) {
  const { user, signOut } = useAuth();
  const { branding, error: brandingError } = useBranding();
  const [initialCache] = useState(() => ({
    overview: readAdminOverviewCache(user?.id),
    contacts: user?.id
      ? readAdminRowsCache(adminContactsCacheKey(user.id, "", 0), user.id, isAdminContact)
      : null,
    domains: user?.id
      ? readAdminRowsCache(adminDomainsCacheKey(user.id, "scraped", "", 0), user.id, isAdminDomainRecord)
      : null,
  }));
  const [authorized, setAuthorized] = useState(false);
  const [checkingRole, setCheckingRole] = useState(true);
  const [overview, setOverview] = useState<Overview | null>(initialCache.overview);
  const [settingsDraft, setSettingsDraft] = useState<GlobalSettings | null>(null);
  const [walletFundingDraft, setWalletFundingDraft] = useState<WalletFundingSettings>({ bank_name: "", account_number: "", account_name: "" });
  const [manualDeposits, setManualDeposits] = useState<ManualDeposit[]>([]);
  const [loadingDeposits, setLoadingDeposits] = useState(false);
  const [reviewingReference, setReviewingReference] = useState("");
  const [savingWalletSettings, setSavingWalletSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [searchKeyDraft, setSearchKeyDraft] = useState<Record<SearchKeyName, string>>({ google_maps_api_key: "", google_cse_api_key: "", google_cse_id: "" });
  const [clearSearchKey, setClearSearchKey] = useState<Record<SearchKeyName, boolean>>({ google_maps_api_key: false, google_cse_api_key: false, google_cse_id: false });
  const [savingSearchKeys, setSavingSearchKeys] = useState(false);
  const [savingBrandAsset, setSavingBrandAsset] = useState<"logo" | "favicon" | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [contacts, setContacts] = useState<AdminContact[]>(initialCache.contacts?.rows ?? []);
  const [contactQuery, setContactQuery] = useState("");
  const [contactPage, setContactPage] = useState(0);
  const [contactTotal, setContactTotal] = useState(initialCache.contacts?.total ?? 0);
  const [contactsLoading, setContactsLoading] = useState(!initialCache.contacts);
  const [domainRecords, setDomainRecords] = useState<AdminDomainRecord[]>(initialCache.domains?.rows ?? []);
  const [domainTotal, setDomainTotal] = useState(initialCache.domains?.total ?? 0);
  const [domainPage, setDomainPage] = useState(0);
  const [domainSource, setDomainSource] = useState<"scraped" | "parsed">("scraped");
  const [domainQuery, setDomainQuery] = useState("");
  const [domainSearchDraft, setDomainSearchDraft] = useState("");
  const [generalView, setGeneralView] = useState<"domains" | "emails" | "jobs" | "campaigns">("domains");
  const [generalCounts, setGeneralCounts] = useState<AdminGeneralDataCounts | null>(null);
  const [generalJobView, setGeneralJobView] = useState<"email_jobs" | "domain_jobs">("email_jobs");
  const [generalCampaignView, setGeneralCampaignView] = useState<"campaigns" | "templates">("campaigns");
  const [generalRecords, setGeneralRecords] = useState<AdminGeneralRecord[]>([]);
  const [generalRecordsTotal, setGeneralRecordsTotal] = useState(0);
  const [generalRecordsQuery, setGeneralRecordsQuery] = useState("");
  const [generalRecordsPage, setGeneralRecordsPage] = useState(0);
  const [generalRecordsLoading, setGeneralRecordsLoading] = useState(false);
  const generalRecordsRequestId = useRef(0);
  const [profileUserId, setProfileUserId] = useState("");
  const [userHistory, setUserHistory] = useState<Record<string, AdminUserHistory>>({});
  const [loadingHistoryId, setLoadingHistoryId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creditGrantAmount, setCreditGrantAmount] = useState(1000);
  const [activeSection, setActiveSection] = useState(initialAdminSection);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [blackTheme, setBlackTheme] = useState(() => {
    try {
      return localStorage.getItem("mailharvest-theme") === "black";
    } catch {
      return false;
    }
  });

  const adminSections = [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    { id: "users", label: "Users", icon: Users },
    { id: "general-data", label: "General Data / Contacts", icon: Database },
    { id: "site-settings", label: "Site & Global Settings", icon: Settings },
    { id: "maps-settings", label: "Maps Settings", icon: MapPinned },
    { id: "credit-management", label: "Credit Management", icon: Wallet },
    { id: "payment-gateways", label: "Payment Gateways", icon: CreditCard },
    { id: "support", label: "Support", icon: LifeBuoy },
  ];

  useEffect(() => {
    document.documentElement.classList.toggle("theme-black", blackTheme);
    try {
      localStorage.setItem("mailharvest-theme", blackTheme ? "black" : "light");
    } catch {
      setError("Theme changed, but could not be saved in this browser.");
    }
  }, [blackTheme]);

  const navigateAdminSection = (sectionId: string) => {
    setActiveSection(sectionId);
    const path = sectionId === "overview" ? "/admin" : `/admin/${sectionId}`;
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
    try {
      localStorage.setItem(ADMIN_SECTION_STORAGE_KEY, sectionId);
    } catch (storageError) {
      setError(storageError instanceof Error ? `Admin section changed, but could not persist it: ${storageError.message}` : "Admin section changed, but could not persist it.");
    }
    setMobileSidebarOpen(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  useEffect(() => {
    const syncSectionFromPath = () => {
      const pathSection = sectionFromAdminPath(window.location.pathname);
      if (pathSection) {
        setActiveSection(pathSection);
        return;
      }
      try {
        const stored = localStorage.getItem(ADMIN_SECTION_STORAGE_KEY);
        if (stored && ADMIN_SECTION_IDS.has(stored)) setActiveSection(stored);
      } catch {
        setActiveSection("overview");
      }
    };
    const syncSectionFromStorage = (event: StorageEvent) => {
      if (event.key && event.key !== ADMIN_SECTION_STORAGE_KEY) return;
      if (event.newValue && ADMIN_SECTION_IDS.has(event.newValue)) setActiveSection(event.newValue);
    };
    if (window.location.pathname === "/admin" && activeSection !== "overview") {
      window.history.replaceState(null, "", `/admin/${activeSection}`);
    }
    try {
      localStorage.setItem(ADMIN_SECTION_STORAGE_KEY, activeSection);
    } catch {
      setError("Could not persist the active administration section in this browser.");
    }
    window.addEventListener("popstate", syncSectionFromPath);
    window.addEventListener("storage", syncSectionFromStorage);
    return () => {
      window.removeEventListener("popstate", syncSectionFromPath);
      window.removeEventListener("storage", syncSectionFromStorage);
    };
  }, [activeSection]);

  const loadOverview = async () => {
    setLoading(true);
    setError("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", { body: { action: "overview" } });
    setLoading(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load admin overview.");
      return;
    }
    setOverview(data as Overview);
  };

  const loadManualDeposits = async () => {
    setLoadingDeposits(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", { body: { action: "manual_deposits" } });
    setLoadingDeposits(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load manual deposits.");
      return;
    }
    setManualDeposits((data.deposits as ManualDeposit[]) ?? []);
  };

  useEffect(() => {
    let active = true;
    const checkRole = async () => {
      const currentUserId = user?.id;
      if (!currentUserId) {
        setCheckingRole(false);
        return;
      }
      setCheckingRole(true);
      const { data, error: roleError } = await supabase.from("user_roles")
        .select("role").eq("user_id", currentUserId).eq("role", "admin").maybeSingle();
      if (!active) return;
      if (roleError) {
        setError(`Could not verify administrator access: ${roleError.message}`);
        setCheckingRole(false);
        return;
      }
      setAuthorized(Boolean(data));
      setCheckingRole(false);
      if (data) {
        void loadOverview();
        void loadManualDeposits();
      }
      else onUnauthorized();
    };
    void checkRole();
    return () => { active = false; };
  }, [user?.id, onUnauthorized]);

  useEffect(() => {
    if (!authorized || !user?.id || !overview) return;
    try {
      localStorage.setItem(adminOverviewCacheKey(user.id), JSON.stringify({
        version: 1,
        userId: user.id,
        overview,
      }));
    } catch (cacheError) {
      setError(cacheError instanceof Error
        ? `Admin overview is available, but this browser could not cache it: ${cacheError.message}`
        : "Admin overview is available, but this browser could not cache it.");
    }
  }, [authorized, overview, user?.id]);

  const filteredUsers = useMemo(() => overview?.users.filter((item) => item.email?.toLowerCase().includes(query.trim().toLowerCase())) ?? [], [overview, query]);

  useEffect(() => {
    if (overview) {
      setSettingsDraft(overview.system_settings);
      setWalletFundingDraft(overview.wallet_funding_settings ?? { bank_name: "", account_number: "", account_name: "" });
    }
  }, [overview]);

  const loadContacts = useCallback(async () => {
    const cacheKey = user?.id ? adminContactsCacheKey(user.id, contactQuery, contactPage) : null;
    const cached = user?.id && cacheKey
      ? readAdminRowsCache(cacheKey, user.id, isAdminContact)
      : null;
    if (cached) {
      setContacts(cached.rows);
      setContactTotal(cached.total);
      setContactsLoading(false);
    } else {
      setContacts([]);
      setContactTotal(0);
      setContactsLoading(true);
    }
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "contacts", query: contactQuery, page: contactPage },
    });
    if (invokeError || data?.error) {
      setContactsLoading(false);
      setError(data?.error ?? invokeError?.message ?? "Could not load contacts.");
      return;
    }
    const nextContacts = (data.contacts as AdminContact[]) ?? [];
    const nextTotal = data.total ?? 0;
    setContacts(nextContacts);
    setContactTotal(nextTotal);
    setContactsLoading(false);
    if (user?.id && cacheKey) {
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ version: 1, userId: user.id, rows: nextContacts, total: nextTotal }));
      } catch (cacheError) {
        setError(cacheError instanceof Error ? `Contacts loaded, but could not cache this page: ${cacheError.message}` : "Contacts loaded, but could not cache this page.");
      }
    }
  }, [contactPage, contactQuery, user?.id]);

  useEffect(() => {
    if (authorized) void loadContacts();
  }, [authorized, loadContacts]);

  const loadDomainRecords = useCallback(async () => {
    const cacheKey = user?.id ? adminDomainsCacheKey(user.id, domainSource, domainQuery, domainPage) : null;
    const cached = user?.id && cacheKey
      ? readAdminRowsCache(cacheKey, user.id, isAdminDomainRecord)
      : null;
    if (cached) {
      setDomainRecords(cached.rows);
      setDomainTotal(cached.total);
      setContactsLoading(false);
    } else {
      setDomainRecords([]);
      setDomainTotal(0);
      setContactsLoading(true);
    }
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "domain_records", source: domainSource, query: domainQuery, page: domainPage },
    });
    if (invokeError || data?.error) {
      setContactsLoading(false);
      setError(data?.error ?? invokeError?.message ?? "Could not load domain records.");
      return;
    }
    const nextRecords = (data.records as AdminDomainRecord[]) ?? [];
    const nextTotal = data.total ?? 0;
    setDomainRecords(nextRecords);
    setDomainTotal(nextTotal);
    setContactsLoading(false);
    if (user?.id && cacheKey) {
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ version: 1, userId: user.id, rows: nextRecords, total: nextTotal }));
      } catch (cacheError) {
        setError(cacheError instanceof Error ? `Domain records loaded, but could not cache this page: ${cacheError.message}` : "Domain records loaded, but could not cache this page.");
      }
    }
  }, [domainPage, domainQuery, domainSource, user?.id]);

  useEffect(() => {
    if (authorized && activeSection === "general-data" && generalView === "domains") void loadDomainRecords();
  }, [activeSection, authorized, generalView, loadDomainRecords]);

  const loadGeneralDataCounts = useCallback(async () => {
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "general_data_counts" },
    });
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load General Data counts.");
      return;
    }
    const counts = data?.counts;
    if (!isRecord(counts) || ![
      "scraped_domains", "parsed_domains", "contacts", "email_jobs", "domain_jobs", "campaigns", "templates",
    ].every((key) => isNumber(counts[key]))) {
      setError("The General Data counts response was incomplete.");
      return;
    }
    setGeneralCounts({
      scraped_domains: counts.scraped_domains as number,
      parsed_domains: counts.parsed_domains as number,
      contacts: counts.contacts as number,
      email_jobs: counts.email_jobs as number,
      domain_jobs: counts.domain_jobs as number,
      campaigns: counts.campaigns as number,
      templates: counts.templates as number,
    });
  }, []);

  useEffect(() => {
    if (authorized && activeSection === "general-data") void loadGeneralDataCounts();
  }, [activeSection, authorized, loadGeneralDataCounts]);

  const generalRecordKind = generalView === "jobs"
    ? generalJobView
    : generalView === "campaigns"
      ? generalCampaignView
      : null;

  const loadGeneralRecords = useCallback(async () => {
    if (!generalRecordKind) return;
    const requestId = ++generalRecordsRequestId.current;
    setGeneralRecordsLoading(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: {
        action: "general_records",
        kind: generalRecordKind,
        query: generalRecordsQuery,
        page: generalRecordsPage,
      },
    });
    if (requestId !== generalRecordsRequestId.current) return;
    setGeneralRecordsLoading(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load General Data records.");
      return;
    }
    if (!Array.isArray(data?.records) || !data.records.every(isAdminGeneralRecord) || !isNumber(data.total)) {
      setError("The General Data records response was incomplete.");
      return;
    }
    setGeneralRecords(data.records);
    setGeneralRecordsTotal(data.total);
  }, [generalRecordKind, generalRecordsPage, generalRecordsQuery]);

  useEffect(() => {
    if (authorized && activeSection === "general-data" && generalRecordKind) void loadGeneralRecords();
    else {
      generalRecordsRequestId.current += 1;
      setGeneralRecordsLoading(false);
    }
  }, [activeSection, authorized, generalRecordKind, loadGeneralRecords]);

  const openUserProfile = async (target: AdminUser) => {
    setProfileUserId(target.id);
    setError("");
    setNotice("");
    window.scrollTo({ top: 0, behavior: "smooth" });
    const cachedHistory = userHistory[target.id] ?? readAdminUserHistoryCache(user?.id, target.id);
    if (cachedHistory && !userHistory[target.id]) {
      setUserHistory((current) => ({ ...current, [target.id]: cachedHistory }));
    }
    if (!cachedHistory) setLoadingHistoryId(target.id);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "user_history", user_id: target.id },
    });
    if (!cachedHistory) setLoadingHistoryId((current) => current === target.id ? "" : current);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load account history.");
      return;
    }
    if (!isAdminUserHistory(data?.history)) {
      setError("The account history response was incomplete and could not be displayed.");
      return;
    }
    setUserHistory((current) => ({ ...current, [target.id]: data.history }));
    if (user?.id) {
      try {
        localStorage.setItem(adminUserHistoryCacheKey(user.id, target.id), JSON.stringify(data.history));
      } catch (cacheError) {
        setError(cacheError instanceof Error
          ? `Account history is available, but could not be cached: ${cacheError.message}`
          : "Account history is available, but could not be cached.");
      }
    }
  };

  const setRole = async (target: AdminUser, role: "admin" | "user") => {
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "set_role", user_id: target.id, role },
    });
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not update role.");
      return;
    }
    await loadOverview();
  };

  const setSuppressed = async (contact: AdminContact, suppressed: boolean) => {
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "suppress_contact", contact_id: contact.id, suppressed },
    });
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not update contact status.");
      return;
    }
    await loadContacts();
    await loadOverview();
  };

  const saveGlobalSettings = async () => {
    if (!settingsDraft) return;
    setSavingSettings(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "update_settings", settings: settingsDraft },
    });
    setSavingSettings(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not save system settings.");
      return;
    }
    setSettingsDraft(data.settings as GlobalSettings);
    window.dispatchEvent(new Event("system-settings-updated"));
    await loadOverview();
  };

  const saveWalletFundingSettings = async () => {
    setSavingWalletSettings(true);
    setError("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "update_wallet_funding_settings", ...walletFundingDraft },
    });
    setSavingWalletSettings(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not save bank details.");
      return;
    }
    setWalletFundingDraft(data.settings as WalletFundingSettings);
    setNotice("Manual funding bank details saved.");
    await loadOverview();
  };

  const reviewManualDeposit = async (deposit: ManualDeposit, decision: "approve" | "reject") => {
    const actionLabel = decision === "approve" ? "approve and credit" : "reject";
    if (!window.confirm(`Are you sure you want to ${actionLabel} this ${deposit.credits.toLocaleString()} credit deposit?`)) return;
    setReviewingReference(deposit.reference);
    setError("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "review_manual_deposit", reference: deposit.reference, decision },
    });
    setReviewingReference("");
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not review this deposit.");
      return;
    }
    setNotice(decision === "approve" ? `Approved ${deposit.credits.toLocaleString()} credits for ${deposit.user_email}.` : "Manual deposit rejected.");
    await loadManualDeposits();
    await loadOverview();
  };

  const saveSearchKeys = async () => {
    setSavingSearchKeys(true);
    setError("");
    setNotice("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "update_search_keys", keys: searchKeyDraft, clear: clearSearchKey },
    });
    setSavingSearchKeys(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not save search provider credentials.");
      return;
    }
    setOverview((current) => current ? { ...current, search_services: data.search_services as SearchServices } : current);
    setSearchKeyDraft({ google_maps_api_key: "", google_cse_api_key: "", google_cse_id: "" });
    setClearSearchKey({ google_maps_api_key: false, google_cse_api_key: false, google_cse_id: false });
    setNotice("Search provider settings saved. Updated credentials are applied to new searches automatically.");
  };

  const uploadBrandAsset = async (asset: "logo" | "favicon", file: File) => {
    setError("");
    setNotice("");
    const allowedTypes = asset === "logo"
      ? ["image/png", "image/jpeg", "image/webp"]
      : ["image/png", "image/jpeg", "image/webp", "image/x-icon", "image/vnd.microsoft.icon"];
    if (!allowedTypes.includes(file.type)) {
      setError(asset === "logo"
        ? "Upload a PNG, JPEG, or WebP logo."
        : "Upload a PNG, JPEG, WebP, or ICO favicon.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError("Brand images must be 2 MB or smaller.");
      return;
    }
    if (!user) {
      setError("Sign in as an administrator to update site branding.");
      return;
    }

    setSavingBrandAsset(asset);
    try {
      const { error: uploadError } = await supabase.storage.from("site-branding").upload(asset, file, {
        cacheControl: "0",
        contentType: file.type,
        upsert: true,
      });
      if (uploadError) {
        setError(uploadError.message);
        return;
      }

      const { data: assetData } = supabase.storage.from("site-branding").getPublicUrl(asset);
      const imageUrl = `${assetData.publicUrl}?v=${Date.now()}`;
      const values = asset === "logo" ? { logo_url: imageUrl } : { favicon_url: imageUrl };
      const { error: settingsError } = await supabase.from("site_branding")
        .update({ ...values, updated_by: user.id, updated_at: new Date().toISOString() })
        .eq("id", 1);
      if (settingsError) {
        setError(settingsError.message);
        return;
      }

      window.dispatchEvent(new Event("site-branding-updated"));
      setNotice(`${asset === "logo" ? "Site logo" : "Favicon"} updated.`);
    } catch (uploadFailure) {
      setError(uploadFailure instanceof Error ? uploadFailure.message : `Could not upload the ${asset}.`);
    } finally {
      setSavingBrandAsset(null);
    }
  };

  const grantCredits = async (target: AdminUser) => {
    setNotice("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "grant_credits", user_id: target.id, amount: creditGrantAmount },
    });
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not grant credits.");
      return;
    }
    setError("");
    setNotice(`Added ${creditGrantAmount.toLocaleString()} purchased credits to ${target.email ?? "the account"}.`);
    await loadOverview();
  };

  const selectedProfile = overview?.users.find((item) => item.id === profileUserId) ?? null;

  if (checkingRole) {
    return startupPreloaderVisible ? null : <LoadingScreen message="Verifying administrator access" />;
  }

  if (!authorized) {
    if (!error) return null;
    return <main className="flex min-h-screen items-center justify-center bg-neutral-50 px-4 text-neutral-900">
      <section role="alert" className="w-full max-w-lg rounded-xl border border-red-200 bg-white p-6">
        <h1 className="text-lg font-semibold">Administrator access could not be verified</h1>
        <p className="mt-2 text-sm text-neutral-600">{error}</p>
        <button type="button" onClick={() => window.location.reload()} className="mt-4 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white">Retry</button>
      </section>
    </main>;
  }

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900">
      {mobileSidebarOpen && <button type="button" aria-label="Close admin navigation" onClick={() => setMobileSidebarOpen(false)} className="fixed inset-0 z-40 bg-black/50 lg:hidden" />}
      <aside className={`fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r border-neutral-200 bg-white transition-transform duration-200 lg:translate-x-0 ${mobileSidebarOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex h-20 items-center justify-between gap-2 border-b border-neutral-200 px-3">
          <BrandMark markClassName="h-24 w-40 max-w-[190px] object-contain p-1" />
          <button type="button" onClick={() => setMobileSidebarOpen(false)} aria-label="Close navigation" className="rounded-lg p-2 text-neutral-500 hover:bg-neutral-100 lg:hidden"><X size={18} /></button>
        </div>
        <nav aria-label="Admin navigation" className="flex-1 space-y-1 overflow-y-auto p-3">
          {adminSections.map(({ id, label, icon: Icon }) => <button
            key={id}
            type="button"
            onClick={() => navigateAdminSection(id)}
            aria-current={activeSection === id ? "page" : undefined}
            className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm font-medium transition-colors ${activeSection === id ? "bg-primary-50 text-primary-700" : "text-neutral-600 hover:bg-neutral-50 hover:text-neutral-900"}`}
          ><Icon size={18} /><span>{label}</span></button>)}
        </nav>
        <div className="border-t border-neutral-200 p-4">
          <p className="truncate text-xs text-neutral-500">{user?.email ?? "Administrator"}</p>
          <p className="mt-1 text-[11px] text-neutral-400">Administrator access</p>
        </div>
      </aside>
      <header className="fixed inset-x-0 top-0 z-30 flex h-16 items-center justify-between border-b border-neutral-200 bg-white px-4 lg:left-64 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <button type="button" onClick={() => setMobileSidebarOpen(true)} aria-label="Open admin navigation" className="rounded-lg border border-neutral-200 p-2 text-neutral-600 lg:hidden"><Menu size={18} /></button>
          <div className="min-w-0">
            <p className="hidden text-[11px] text-neutral-400 sm:block">Administration / {adminSections.find((section) => section.id === activeSection)?.label ?? "Overview"}</p>
            <h1 className="truncate text-sm font-semibold sm:text-base">{adminSections.find((section) => section.id === activeSection)?.label ?? "Overview"}</h1>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <span className="max-w-20 truncate text-[10px] text-neutral-500 sm:max-w-36 sm:text-xs" title={user?.email ?? undefined}>{user?.email}</span>
          <button type="button" onClick={() => setBlackTheme((current) => !current)} aria-label={`Switch to ${blackTheme ? "light" : "dark"} theme`} title={`Switch to ${blackTheme ? "light" : "dark"} theme`} className="rounded-lg border border-neutral-200 p-2 text-neutral-600 hover:bg-neutral-50">{blackTheme ? <Sun size={17} /> : <Moon size={17} />}</button>
          <button type="button" onClick={() => void loadOverview()} disabled={loading} title="Refresh dashboard" aria-label="Refresh dashboard" className="rounded-lg border border-neutral-200 p-2 text-neutral-600 hover:bg-neutral-50 disabled:opacity-50">{loading ? <Loader2 className="animate-spin" size={17} /> : <RefreshCw size={17} />}</button>
          <button type="button" onClick={() => void signOut()} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-2.5 py-2 text-sm font-medium text-neutral-600 hover:bg-neutral-50 sm:px-3"><LogOut size={16} /><span className="hidden sm:inline">Log out</span></button>
        </div>
      </header>
      <main className="min-h-screen px-4 pb-10 pt-20 sm:px-6 lg:ml-64 lg:px-8">
      {error && <div role="alert" className="mb-5 flex gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700"><AlertCircle size={16} className="mt-0.5 shrink-0" />{error}</div>}
      {notice && <div role="status" className="mb-5 rounded-lg border border-green-300 bg-green-50 p-3 text-sm text-green-800">{notice}</div>}
      {activeSection === "overview" && loading && <NetvantagePreloader statusText={overview ? "Refreshing dashboard metrics..." : "Loading admin analytics..."} />}
      {overview && activeSection === "overview" && <section id="admin-overview" className="scroll-mt-24">
          <div className="mb-5">
            <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-primary-700"><BarChart3 size={14} />Platform overview</p>
            <h2 className="mt-1 text-2xl font-bold">Operational snapshot</h2>
            <p className="mt-1 text-sm text-neutral-500">Live totals from the platform’s existing account, scraping, verification, messaging, and billing records.</p>
          </div>
          <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
            {overviewMetricKeys.map((key) => <article key={key} className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm sm:p-5">
              <p className="text-sm font-medium text-neutral-500">{countLabels[key] ?? key}</p>
              <p className="mt-3 text-3xl font-semibold tracking-tight">{(overview.counts[key] ?? 0).toLocaleString()}</p>
            </article>)}
          </div>
      </section>}
      {overview && activeSection === "site-settings" && <>
        <section id="admin-site-settings" className="mb-6 scroll-mt-24 border border-neutral-200 bg-white rounded-lg">
          <header className="p-5 border-b border-neutral-200"><h2 className="font-semibold">Global settings</h2></header>
          {settingsDraft && <div className="p-5 grid gap-5 md:grid-cols-3 xl:grid-cols-5 items-end">
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={settingsDraft.allow_signups} onChange={(event) => setSettingsDraft({ ...settingsDraft, allow_signups: event.target.checked })} className="mt-1 accent-primary-600" />
              <span><span className="block font-medium">Allow account registration</span><span className="mt-1 block text-xs text-neutral-500">New accounts are blocked at the database when disabled.</span></span>
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={settingsDraft.maintenance_mode} onChange={(event) => setSettingsDraft({ ...settingsDraft, maintenance_mode: event.target.checked })} className="mt-1 accent-primary-600" />
              <span><span className="block font-medium">Maintenance mode</span><span className="mt-1 block text-xs text-neutral-500">Blocks app access and service operations; admin access remains available.</span></span>
            </label>
            <label className="text-sm font-medium">Maximum domains per scrape request
              <input type="number" min={1} max={5} value={settingsDraft.max_domains_per_run} onChange={(event) => setSettingsDraft({ ...settingsDraft, max_domains_per_run: Number(event.target.value) })} className="mt-1 block w-full max-w-36 px-3 py-2 border border-neutral-200 rounded-lg" />
            </label>
            <label className="text-sm font-medium">Free credits per UTC day
              <input type="number" min={0} max={100000} value={settingsDraft.daily_free_credits} onChange={(event) => setSettingsDraft({ ...settingsDraft, daily_free_credits: Number(event.target.value) })} className="mt-1 block w-full max-w-36 px-3 py-2 border border-neutral-200 rounded-lg" />
            </label>
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" checked={settingsDraft.web_search_enabled} onChange={(event) => setSettingsDraft({ ...settingsDraft, web_search_enabled: event.target.checked })} className="mt-1 accent-primary-600" />
              <span><span className="block font-medium">Enable web search</span><span className="mt-1 block text-xs text-neutral-500">Hide keyword search from scraping pages when disabled.</span></span>
            </label>
            <div className="md:col-span-3 xl:col-span-5">
              <button onClick={() => void saveGlobalSettings()} disabled={savingSettings} className="inline-flex items-center gap-2 px-4 py-2 bg-primary-600 hover:bg-primary-700 text-white rounded-lg text-sm font-medium disabled:opacity-50">
                {savingSettings ? <Loader2 className="animate-spin" size={16} /> : <Save size={16} />}
                Save settings
              </button>
            </div>
          </div>}
        </section>
        <section className="mb-6 border border-neutral-200 bg-white rounded-lg">
          <header className="p-5 border-b border-neutral-200">
            <h2 className="font-semibold">Site branding</h2>
            <p className="mt-1 text-sm text-neutral-500">Upload the logo and browser favicon shown across NetVantage. PNG, JPEG, and WebP are supported; ICO is also supported for favicons. Maximum file size is 2 MB.</p>
          </header>
          {brandingError && <p role="alert" className="m-5 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">Could not load branding settings: {brandingError}. Apply the site branding migration before uploading assets.</p>}
          <div className="grid gap-5 p-5 md:grid-cols-2">
            {([
              ["logo", "Site logo", "image/png,image/jpeg,image/webp", branding.logoUrl],
              ["favicon", "Browser favicon", "image/png,image/jpeg,image/webp,image/x-icon,image/vnd.microsoft.icon,.ico", branding.faviconUrl],
            ] as const).map(([asset, label, accept, imageUrl]) => (
              <div key={asset} className="rounded-lg border border-neutral-200 p-4">
                <p className="text-sm font-medium">{label}</p>
                <div className="mt-3 flex h-24 items-center justify-center rounded-lg bg-neutral-50 p-3">
                  <img src={imageUrl ?? "/pwa-icon-512.png"} alt={`${label} preview`} className="max-h-full max-w-full object-contain" />
                </div>
                <label className={`mt-3 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 ${savingBrandAsset !== null ? "pointer-events-none opacity-50" : ""}`}>
                  {savingBrandAsset === asset ? <Loader2 className="animate-spin" size={15} /> : <Upload size={15} />}
                  {savingBrandAsset === asset ? "Uploading…" : `Upload ${label.toLowerCase()}`}
                  <input type="file" accept={accept} disabled={savingBrandAsset !== null} onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void uploadBrandAsset(asset, file);
                    event.currentTarget.value = "";
                  }} className="sr-only" />
                </label>
              </div>
            ))}
          </div>
        </section>
        <section className="mb-6 border border-neutral-200 bg-white rounded-lg">
          <header className="p-5 border-b border-neutral-200"><h2 className="font-semibold">Manual wallet funding</h2><p className="mt-1 text-sm text-neutral-500">Bank details are shown to signed-in users who choose manual transfer.</p></header>
          <div className="grid gap-4 p-5 md:grid-cols-3">
            <label className="text-sm font-medium">Bank name<input value={walletFundingDraft.bank_name} onChange={(event) => setWalletFundingDraft({ ...walletFundingDraft, bank_name: event.target.value })} maxLength={100} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 font-normal" /></label>
            <label className="text-sm font-medium">Account number<input inputMode="numeric" value={walletFundingDraft.account_number} onChange={(event) => setWalletFundingDraft({ ...walletFundingDraft, account_number: event.target.value })} maxLength={34} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 font-mono font-normal" /></label>
            <label className="text-sm font-medium">Account name<input value={walletFundingDraft.account_name} onChange={(event) => setWalletFundingDraft({ ...walletFundingDraft, account_name: event.target.value })} maxLength={120} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 font-normal" /></label>
            <div className="md:col-span-3"><button onClick={() => void saveWalletFundingSettings()} disabled={savingWalletSettings} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{savingWalletSettings ? <Loader2 className="animate-spin" size={16} /> : <Save size={16} />}Save bank details</button></div>
          </div>
        </section>
        <section className="mb-6 overflow-hidden rounded-lg border border-neutral-200 bg-white">
          <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Manual deposit review</h2><p className="mt-1 text-sm text-neutral-500">Approving a deposit immediately adds its purchased credits.</p></div><button onClick={() => void loadManualDeposits()} disabled={loadingDeposits} aria-label="Refresh manual deposits" title="Refresh deposits" className="rounded-lg border border-neutral-200 p-2 disabled:opacity-50">{loadingDeposits ? <Loader2 className="animate-spin" size={17} /> : <RefreshCw size={17} />}</button></header>
          {loadingDeposits ? <NetvantagePreloader statusText="Loading manual deposits..." /> : manualDeposits.length === 0 ? <p className="p-6 text-sm text-neutral-500">No deposits are waiting for review.</p> : <div className="divide-y divide-neutral-100">{manualDeposits.map((deposit) => <article key={deposit.reference} className="flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="min-w-0"><p className="text-sm font-medium">{deposit.user_email}</p><p className="mt-1 font-mono text-xs text-neutral-500">{deposit.reference}</p><p className="mt-1 text-xs text-neutral-500">{deposit.currency} {(deposit.amount_minor / 100).toLocaleString()} · {deposit.credits.toLocaleString()} credits · {new Date(deposit.created_at).toLocaleString()}</p></div>
            <div className="flex items-center gap-2">{deposit.proof_url && <a href={deposit.proof_url} target="_blank" rel="noreferrer" className="rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium">View proof</a>}<button onClick={() => void reviewManualDeposit(deposit, "reject")} disabled={reviewingReference === deposit.reference} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium text-red-700 disabled:opacity-50">Reject</button><button onClick={() => void reviewManualDeposit(deposit, "approve")} disabled={reviewingReference === deposit.reference} className="rounded-lg bg-green-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">{reviewingReference === deposit.reference ? "Reviewing…" : "Approve"}</button></div>
          </article>)}</div>}
        </section>
      </>}
      {overview && activeSection === "maps-settings" && <>
        <section id="admin-maps-settings" className="mb-6 scroll-mt-24 border border-neutral-200 bg-white rounded-lg">
          <header className="p-5 border-b border-neutral-200"><h2 className="font-semibold">Maps &amp; search provider settings</h2><p className="mt-1 text-sm text-neutral-500">Credentials are saved server-side and never returned to this page. The current schema stores Maps search queries and result counts, not individual Places results.</p></header>
          <div className="grid gap-5 p-5 md:grid-cols-2">
            {([
              ["google_maps_api_key", "google_maps_api_key_source", "Google Maps Places API key"],
              ["google_cse_api_key", "google_cse_api_key_source", "Google Custom Search API key"],
              ["google_cse_id", "google_cse_id_source", "Google Custom Search engine ID"],
            ] as const).map(([keyName, sourceKey, label]) => {
              const configured = overview.search_services?.[keyName] ?? false;
              const source = overview.search_services?.[sourceKey] ?? "none";
              return <label key={keyName} className="block text-sm font-medium">
                <span className="flex items-center justify-between gap-2"><span>{label}</span><span className={`text-xs font-medium ${configured ? "text-green-700" : "text-neutral-400"}`}>{source === "environment" ? "Configured via Edge secret" : configured ? "Configured" : "Not configured"}</span></span>
                <input
                  type="password"
                  autoComplete="off"
                  value={searchKeyDraft[keyName]}
                  onChange={(event) => {
                    setSearchKeyDraft((current) => ({ ...current, [keyName]: event.target.value }));
                    setClearSearchKey((current) => ({ ...current, [keyName]: false }));
                  }}
                  placeholder={configured ? "Saved securely; enter a new value to replace" : "Enter API credential"}
                  className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm font-normal"
                />
                {source === "database" && <button type="button" onClick={() => {
                  setSearchKeyDraft((current) => ({ ...current, [keyName]: "" }));
                  setClearSearchKey((current) => ({ ...current, [keyName]: !current[keyName] }));
                }} className={`mt-1 text-xs font-medium ${clearSearchKey[keyName] ? "text-red-700" : "text-neutral-500 hover:text-red-700"}`}>
                  {clearSearchKey[keyName] ? "Key will be removed on save" : "Remove saved key"}
                </button>}
              </label>;
            })}
            <div className="md:col-span-2">
              <button onClick={() => void saveSearchKeys()} disabled={savingSearchKeys} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                {savingSearchKeys ? <Loader2 className="animate-spin" size={16} /> : <Save size={16} />}
                Save search credentials
              </button>
            </div>
          </div>
        </section>
      </>}
      {overview && activeSection === "users" && <>
        {selectedProfile ? <AdminUserDetailProfile
          targetUser={selectedProfile}
          currentAdminId={user?.id}
          history={userHistory[selectedProfile.id]}
          historyLoading={loadingHistoryId === selectedProfile.id}
          grantAmount={creditGrantAmount}
          onBack={() => {
            setProfileUserId("");
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onGrant={grantCredits}
          onSetRole={setRole}
        /> : <>
          <section className="mb-6 flex items-center gap-4 rounded-lg border border-neutral-200 bg-white p-4 sm:p-5">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary-50 text-primary-700"><Users size={20} /></span>
            <div><p className="text-sm text-neutral-500">Registered users</p><p className="mt-1 text-2xl font-semibold">{overview.counts.users.toLocaleString()}</p></div>
          </section>
          <section id="admin-users" className="scroll-mt-24 overflow-hidden rounded-lg border border-neutral-200 bg-white">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5">
              <h2 className="flex items-center gap-2 font-semibold"><Users size={17} />Accounts</h2>
              <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
                <label className="text-xs text-neutral-500">Grant credits<input type="number" min={1} max={100000000} value={creditGrantAmount} onChange={(event) => setCreditGrantAmount(Number(event.target.value))} className="ml-2 w-28 rounded border border-neutral-200 px-2 py-1.5 text-sm text-neutral-800" /></label>
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by email" className="min-w-0 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm sm:max-w-56" />
              </div>
            </header>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Account</th><th className="p-3">Joined</th><th className="p-3">Last active</th><th className="p-3">Available credits</th><th className="p-3">Access</th></tr></thead>
                <tbody className="divide-y divide-neutral-100">
                  {filteredUsers.map((item) => <tr key={item.id} tabIndex={0} role="button" aria-label={`Open ${item.email ?? "user"} profile`} onClick={() => void openUserProfile(item)} onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      void openUserProfile(item);
                    }
                  }} className="cursor-pointer outline-none hover:bg-neutral-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500">
                    <td className="p-3"><div className="flex min-w-0 items-center gap-2.5">
                      <button type="button" onClick={(event) => { event.stopPropagation(); void openUserProfile(item); }} aria-label={`View ${item.email ?? "user"} profile`} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-50 text-primary-700"><UserRound size={17} /></button>
                      <button type="button" onClick={(event) => { event.stopPropagation(); void openUserProfile(item); }} className="min-w-0 truncate text-left font-medium hover:text-primary-700">{item.email ?? "No email"}<span className="mt-0.5 block text-xs font-normal text-primary-700">View profile</span></button>
                    </div></td>
                    <td className="whitespace-nowrap p-3">{new Date(item.created_at).toLocaleDateString()}</td>
                    <td className="whitespace-nowrap p-3"><span>{item.last_sign_in_at ? new Date(item.last_sign_in_at).toLocaleDateString() : "Never"}</span><span className={`mt-1 block text-[11px] ${item.last_sign_in_at && Date.now() - new Date(item.last_sign_in_at).getTime() < 30 * 86400000 ? "text-green-700" : "text-neutral-400"}`}>{item.last_sign_in_at && Date.now() - new Date(item.last_sign_in_at).getTime() < 30 * 86400000 ? "Recently active" : "No recent sign-in"}</span></td>
                    <td className="p-3"><span className="block whitespace-nowrap">{item.credit_balance ? (Number(item.credit_balance.daily_remaining) + Number(item.credit_balance.subscription_remaining) + Number(item.credit_balance.purchased_credits)).toLocaleString() : "Not initialized"}</span>{item.credit_balance && <span className="text-xs text-neutral-500">{Number(item.credit_balance.daily_remaining).toLocaleString()} daily + {Number(item.credit_balance.subscription_remaining).toLocaleString()} plan + {Number(item.credit_balance.purchased_credits).toLocaleString()} wallet</span>}<button type="button" onClick={(event) => { event.stopPropagation(); void grantCredits(item); }} disabled={!Number.isInteger(creditGrantAmount) || creditGrantAmount < 1} className="mt-1 inline-flex items-center gap-1 rounded border border-neutral-200 px-2 py-1 text-xs hover:border-primary-300 hover:text-primary-700 disabled:opacity-50"><Coins size={12} />Grant</button></td>
                    <td className="p-3"><button type="button" onClick={(event) => { event.stopPropagation(); void setRole(item, item.roles.includes("admin") ? "user" : "admin"); }} disabled={item.id === user?.id} className="whitespace-nowrap rounded border border-neutral-200 px-2.5 py-1 text-xs disabled:opacity-50">{item.roles.includes("admin") ? "Remove admin" : "Make admin"}</button></td>
                  </tr>)}
                  {filteredUsers.length === 0 && <tr><td colSpan={5} className="p-8 text-center text-neutral-500">No matching accounts.</td></tr>}
                </tbody>
              </table>
            </div>
            <p className="border-t border-neutral-200 p-4 text-xs text-neutral-500">Showing {filteredUsers.length.toLocaleString()} of {overview.users.length.toLocaleString()} accounts.</p>
          </section>
        </>}
      </>}
      {overview && activeSection === "general-data" && <>
        <section id="admin-general-data" className="mt-6 scroll-mt-24 overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
            <div><h2 className="font-semibold">General Data / Contacts</h2><p className="mt-1 text-sm text-neutral-500">Browse platform-wide records by category with search and pagination.</p></div>
          </header>
          <nav aria-label="General Data groups" className="grid grid-cols-2 gap-2 border-b border-neutral-200 p-3 sm:grid-cols-4">
            {([
              ["domains", "Domains", generalCounts ? generalCounts.scraped_domains + generalCounts.parsed_domains : null],
              ["emails", "Emails / Contacts", generalCounts?.contacts ?? null],
              ["jobs", "Scrape Jobs", generalCounts ? generalCounts.email_jobs + generalCounts.domain_jobs : null],
              ["campaigns", "Campaigns & Templates", generalCounts ? generalCounts.campaigns + generalCounts.templates : null],
            ] as const).map(([view, label, count]) => <button
              key={view}
              type="button"
              onClick={() => {
                setGeneralView(view);
                setGeneralRecordsQuery("");
                setGeneralRecordsPage(0);
              }}
              aria-pressed={generalView === view}
              className={`flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left text-xs font-semibold sm:text-sm ${generalView === view ? "border-primary-300 bg-primary-50 text-primary-800" : "border-neutral-200 text-neutral-600 hover:bg-neutral-50"}`}
            ><span className="truncate">{label}</span><span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] text-neutral-600">{count === null ? "…" : count.toLocaleString()}</span></button>)}
          </nav>
          {generalView === "emails" ? <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4">
              <p className="text-xs text-neutral-500">Extracted addresses across accounts, including owner, source, verification and contact status.</p>
              <div className="flex w-full gap-2 sm:w-auto"><input value={contactQuery} onChange={(event) => { setContactQuery(event.target.value); setContactPage(0); }} placeholder="Search email addresses" className="min-w-0 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm sm:w-64" /><button type="button" onClick={() => downloadAdminCsv("general-emails-page.csv", [["email", "domain", "user_id", "source_run_id", "status", "last_seen_at"], ...contacts.map((contact) => [contact.email, contact.domain ?? "", contact.user_id, contact.source_run_id ?? "", contact.suppressed_at ? "suppressed" : contact.last_sent_at ? "previously_sent" : "available", contact.last_seen_at])])} disabled={!contacts.length} className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50"><Download size={14} />Export page</button></div>
            </div>
            <div className="overflow-x-auto"><table className="w-full min-w-[950px] text-left text-sm"><thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Email</th><th className="p-3">Domain</th><th className="p-3">Owner</th><th className="p-3">Source batch</th><th className="p-3">Verification</th><th className="p-3">Contact status</th><th className="p-3">Last seen</th></tr></thead><tbody className="divide-y divide-neutral-100">{contactsLoading && contacts.length === 0 ? <tr><td colSpan={7} className="p-8 text-center text-neutral-500"><Loader2 className="mx-auto mb-2 animate-spin" size={18} />Loading email records</td></tr> : contacts.map((contact) => <tr key={contact.id}><td className="p-3 font-mono">{contact.email}</td><td className="p-3">{contact.domain ?? "—"}</td><td className="p-3 font-mono text-xs">{contact.user_id}</td><td className="p-3 font-mono text-xs">{contact.source_run_id ?? "Unknown source"}</td><td className="p-3 capitalize">{contact.verification_status?.replace(/_/g, " ") ?? "Not verified"}</td><td className="p-3"><span className="mr-2 text-xs">{contact.suppressed_at ? "Suppressed" : contact.last_sent_at ? "Previously sent" : "Available"}</span><button type="button" onClick={() => void setSuppressed(contact, !contact.suppressed_at)} className="rounded border border-neutral-200 px-2 py-1 text-xs">{contact.suppressed_at ? "Restore" : "Suppress"}</button></td><td className="whitespace-nowrap p-3">{new Date(contact.last_seen_at).toLocaleDateString()}</td></tr>)}{!contactsLoading && contacts.length === 0 && <tr><td colSpan={7} className="p-8 text-center text-neutral-500">No matching email records.</td></tr>}</tbody></table></div>
            <footer className="flex items-center justify-between border-t border-neutral-200 p-4 text-xs text-neutral-500"><span>{contactTotal.toLocaleString()} emails · page {contactPage + 1}</span><div className="flex gap-2"><button disabled={contactPage === 0 || contactsLoading} onClick={() => setContactPage((page) => page - 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Previous</button><button disabled={(contactPage + 1) * 50 >= contactTotal || contactsLoading} onClick={() => setContactPage((page) => page + 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Next</button></div></footer>
          </> : generalView === "domains" ? <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4">
              <div className="flex flex-wrap gap-2" role="group" aria-label="Domain source">
                <button type="button" onClick={() => { setDomainSource("scraped"); setDomainPage(0); }} aria-pressed={domainSource === "scraped"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${domainSource === "scraped" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Scraped domains ({generalCounts?.scraped_domains.toLocaleString() ?? "…"})</button>
                <button type="button" onClick={() => { setDomainSource("parsed"); setDomainPage(0); }} aria-pressed={domainSource === "parsed"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${domainSource === "parsed" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Extracted domains ({generalCounts?.parsed_domains.toLocaleString() ?? "…"})</button>
              </div>
              <div className="flex w-full gap-2 sm:w-auto"><input value={domainSearchDraft} onChange={(event) => setDomainSearchDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { setDomainQuery(domainSearchDraft); setDomainPage(0); } }} placeholder="Search domains" className="min-w-0 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm sm:w-64" /><button type="button" onClick={() => { setDomainQuery(domainSearchDraft); setDomainPage(0); }} disabled={contactsLoading} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">Search</button><button type="button" onClick={() => downloadAdminCsv("general-domains-page.csv", [["domain", "run_id", "user_id", "status", "created_at"], ...domainRecords.map((record) => [record.domain ?? "", record.run_id, record.user_id, record.status ?? record.category ?? "", record.created_at])])} disabled={!domainRecords.length} className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50"><Download size={14} />Export page</button></div>
            </div>
            <div className="overflow-x-auto"><table className="w-full min-w-[750px] text-left text-sm"><thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Domain</th><th className="p-3">Batch / run</th><th className="p-3">Owner</th><th className="p-3">Classification</th><th className="p-3">Source / date</th></tr></thead><tbody className="divide-y divide-neutral-100">{contactsLoading && domainRecords.length === 0 ? <tr><td colSpan={5} className="p-8 text-center text-neutral-500"><Loader2 className="mx-auto mb-2 animate-spin" size={18} />Loading domain records</td></tr> : domainRecords.map((record) => <tr key={record.id}><td className="p-3 font-mono">{record.domain ?? "No official domain"}</td><td className="p-3 font-mono text-xs">{record.run_id}</td><td className="p-3 font-mono text-xs">{record.user_id}</td><td className="p-3">{record.status ?? record.category ?? "Extracted"}</td><td className="p-3 text-xs text-neutral-500">{record.source_page_url ?? new Date(record.created_at).toLocaleString()}</td></tr>)}{!contactsLoading && domainRecords.length === 0 && <tr><td colSpan={5} className="p-8 text-center text-neutral-500">No domain records match this filter.</td></tr>}</tbody></table></div>
            <footer className="flex items-center justify-between border-t border-neutral-200 p-4 text-xs text-neutral-500"><span>{domainTotal.toLocaleString()} domain records · page {domainPage + 1}</span><div className="flex gap-2"><button disabled={domainPage === 0 || contactsLoading} onClick={() => setDomainPage((page) => page - 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Previous</button><button disabled={(domainPage + 1) * 50 >= domainTotal || contactsLoading} onClick={() => setDomainPage((page) => page + 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Next</button></div></footer>
          </> : <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4">
              <div className="flex flex-wrap gap-2">
                {generalView === "jobs" ? <>
                  <button type="button" onClick={() => { setGeneralJobView("email_jobs"); setGeneralRecordsPage(0); }} aria-pressed={generalJobView === "email_jobs"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${generalJobView === "email_jobs" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Email jobs ({generalCounts?.email_jobs.toLocaleString() ?? "…"})</button>
                  <button type="button" onClick={() => { setGeneralJobView("domain_jobs"); setGeneralRecordsPage(0); }} aria-pressed={generalJobView === "domain_jobs"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${generalJobView === "domain_jobs" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Domain jobs ({generalCounts?.domain_jobs.toLocaleString() ?? "…"})</button>
                </> : <>
                  <button type="button" onClick={() => { setGeneralCampaignView("campaigns"); setGeneralRecordsPage(0); }} aria-pressed={generalCampaignView === "campaigns"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${generalCampaignView === "campaigns" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Campaigns ({generalCounts?.campaigns.toLocaleString() ?? "…"})</button>
                  <button type="button" onClick={() => { setGeneralCampaignView("templates"); setGeneralRecordsPage(0); }} aria-pressed={generalCampaignView === "templates"} className={`rounded-full px-3 py-1.5 text-xs font-medium ${generalCampaignView === "templates" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}>Templates ({generalCounts?.templates.toLocaleString() ?? "…"})</button>
                </>}
              </div>
              <input value={generalRecordsQuery} onChange={(event) => { setGeneralRecordsQuery(event.target.value); setGeneralRecordsPage(0); }} placeholder={generalView === "jobs" ? "Filter by domain or source" : generalCampaignView === "campaigns" ? "Filter by campaign status" : "Filter by template subject"} className="min-w-0 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm sm:max-w-72" />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[850px] text-left text-sm">
                <thead className="bg-neutral-50 text-neutral-500"><tr>
                  <th className="p-3">{generalView === "jobs" ? "Job / source" : generalCampaignView === "campaigns" ? "Campaign" : "Template"}</th>
                  <th className="p-3">Owner</th>
                  {generalView === "jobs" ? <><th className="p-3">Status</th><th className="p-3">Processed count</th></> : generalCampaignView === "campaigns" ? <><th className="p-3">Status</th><th className="p-3">Sent</th><th className="p-3">Delivered / failed</th></> : <th className="p-3">Recipients</th>}
                  <th className="p-3">Created</th>
                </tr></thead>
                <tbody className="divide-y divide-neutral-100">
                  {generalRecordsLoading && generalRecords.length === 0 ? <tr><td colSpan={generalView === "jobs" || generalCampaignView === "templates" ? 5 : 6} className="p-8 text-center text-neutral-500"><Loader2 className="mx-auto mb-2 animate-spin" size={18} />Loading records</td></tr> : generalRecords.map((record) => <tr key={record.id}>
                    <td className="max-w-sm p-3"><p className="truncate font-medium">{String(record.domain ?? record.source_url ?? record.subject ?? "Campaign")}</p>{generalView === "jobs" && <p className="mt-1 text-xs text-neutral-500">{String(record.source_type ?? (generalJobView === "email_jobs" ? "Email scrape" : "Domain scrape"))}</p>}</td>
                    <td className="p-3 font-mono text-xs">{record.user_id}</td>
                    {generalView === "jobs" ? <><td className="p-3">{String(record.status ?? "Unknown")}</td><td className="p-3">{Number(record.total_emails ?? record.total_domains ?? 0).toLocaleString()}</td></> : generalCampaignView === "campaigns" ? <><td className="p-3">{String(record.status ?? "Unknown")}</td><td className="p-3">{Number(record.total_sent ?? 0).toLocaleString()}</td><td className="p-3">{Number(record.delivered_count ?? 0).toLocaleString()} delivered · {Number(record.total_failed ?? 0).toLocaleString()} failed</td></> : <td className="p-3">{String(record.recipient_type ?? "All recipients")}</td>}
                    <td className="whitespace-nowrap p-3 text-xs text-neutral-500">{new Date(record.created_at).toLocaleString()}</td>
                  </tr>)}
                  {!generalRecordsLoading && generalRecords.length === 0 && <tr><td colSpan={generalView === "jobs" || generalCampaignView === "templates" ? 5 : 6} className="p-8 text-center text-neutral-500">No matching records.</td></tr>}
                </tbody>
              </table>
            </div>
            <footer className="flex items-center justify-between border-t border-neutral-200 p-4 text-xs text-neutral-500">
              <span>{generalRecordsTotal.toLocaleString()} records · page {generalRecordsPage + 1}</span>
              <div className="flex gap-2">
                <button type="button" disabled={generalRecordsPage === 0 || generalRecordsLoading} onClick={() => setGeneralRecordsPage((page) => page - 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Previous</button>
                <button type="button" disabled={(generalRecordsPage + 1) * 50 >= generalRecordsTotal || generalRecordsLoading} onClick={() => setGeneralRecordsPage((page) => page + 1)} className="rounded border border-neutral-200 px-3 py-1.5 disabled:opacity-40">Next</button>
              </div>
            </footer>
          </>}
        </section>
      </>}
      {overview && activeSection === "support" && <section id="admin-support" className="scroll-mt-24 overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
        <header className="flex items-center gap-2 border-b border-neutral-200 p-4 font-semibold"><LifeBuoy size={16} />Support &amp; system activity</header>
        <p className="border-b border-neutral-100 px-4 py-3 text-xs text-neutral-500">Recent administrative notices from the existing audit log. A ticket inbox is not configured in the current database.</p>
        <div className="divide-y divide-neutral-100">
          {overview.audit_log.map((entry) => <article key={entry.id} className="p-4">
            <p className="text-sm font-medium capitalize">{entry.action.replace(/_/g, " ")}</p>
            <time className="mt-1 block text-xs text-neutral-500">{new Date(entry.created_at).toLocaleString()}</time>
          </article>)}
          {overview.audit_log.length === 0 && <p className="p-5 text-sm text-neutral-500">No system notices or administrative activity recorded.</p>}
        </div>
      </section>}
      {activeSection === "credit-management" && <AdminCreditManagementPage />}
      {activeSection === "payment-gateways" && <AdminPaymentGatewaysPage />}
      </main>
    </div>
  );
}