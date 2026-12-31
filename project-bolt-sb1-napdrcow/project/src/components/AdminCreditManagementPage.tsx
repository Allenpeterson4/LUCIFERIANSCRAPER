import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus, RefreshCw, Save } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";

type BillingInterval = "day" | "week" | "month" | "year";

interface PaygTier {
  credits: number;
  amount_minor: number;
}

interface SubscriptionPlan {
  id: string;
  slug: string;
  name: string;
  credits_limit: number;
  price_minor: number;
  currency: string;
  billing_interval: BillingInterval;
  interval_count: number;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface CreditManagementData {
  catalog: { currency: string; min_payg_credits: number; max_payg_credits: number };
  tiers: PaygTier[];
  plans: SubscriptionPlan[];
  daily_free_credits: number;
  active_subscription_count: number;
  active_subscriptions: Array<Record<string, unknown>>;
  recent_transactions: Array<Record<string, unknown>>;
}

interface PlanDraft {
  id?: string;
  slug: string;
  name: string;
  credits_limit: number;
  price_major: number;
  currency: string;
  billing_interval: BillingInterval;
  interval_count: number;
  enabled: boolean;
  sort_order: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readManagementData(value: unknown): CreditManagementData | null {
  if (!isRecord(value) || !isRecord(value.catalog) || !Array.isArray(value.tiers) ||
      !Array.isArray(value.plans) || !Array.isArray(value.active_subscriptions) ||
      !Array.isArray(value.recent_transactions)) return null;
  if (typeof value.catalog.currency !== "string" ||
      typeof value.catalog.min_payg_credits !== "number" ||
      typeof value.catalog.max_payg_credits !== "number" ||
      typeof value.daily_free_credits !== "number" ||
      typeof value.active_subscription_count !== "number") return null;
  const tiers = value.tiers.filter((tier): tier is PaygTier =>
    isRecord(tier) && typeof tier.credits === "number" && typeof tier.amount_minor === "number");
  const plans = value.plans.filter((plan): plan is SubscriptionPlan =>
    isRecord(plan) && typeof plan.id === "string" && typeof plan.slug === "string" &&
    typeof plan.name === "string" && typeof plan.credits_limit === "number" &&
    typeof plan.price_minor === "number" && typeof plan.currency === "string" &&
    ["day", "week", "month", "year"].includes(String(plan.billing_interval)) &&
    typeof plan.interval_count === "number" && typeof plan.enabled === "boolean" &&
    typeof plan.sort_order === "number" && typeof plan.created_at === "string" &&
    typeof plan.updated_at === "string");
  if (tiers.length !== value.tiers.length || plans.length !== value.plans.length) return null;
  return {
    catalog: value.catalog as CreditManagementData["catalog"],
    tiers,
    plans,
    daily_free_credits: value.daily_free_credits,
    active_subscription_count: value.active_subscription_count,
    active_subscriptions: value.active_subscriptions.filter(isRecord),
    recent_transactions: value.recent_transactions.filter(isRecord),
  };
}

function emptyPlan(currency: string, sortOrder: number): PlanDraft {
  return {
    slug: "",
    name: "",
    credits_limit: 100000,
    price_major: 1000,
    currency,
    billing_interval: "month",
    interval_count: 1,
    enabled: true,
    sort_order: sortOrder,
  };
}

export function AdminCreditManagementPage() {
  const [data, setData] = useState<CreditManagementData | null>(null);
  const [tiers, setTiers] = useState<Array<PaygTier & { amount_major: number }>>([]);
  const [currency, setCurrency] = useState("NGN");
  const [minimumCredits, setMinimumCredits] = useState(1000);
  const [maximumCredits, setMaximumCredits] = useState(2000000);
  const [dailyCredits, setDailyCredits] = useState(1000);
  const [planDraft, setPlanDraft] = useState<PlanDraft>(emptyPlan("NGN", 0));
  const [savingCatalog, setSavingCatalog] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data: result, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "credit_management" },
    });
    setLoading(false);
    if (invokeError || result?.error) {
      setError(result?.error ?? invokeError?.message ?? "Could not load Credit Management.");
      return;
    }
    const parsed = readManagementData(result);
    if (!parsed) {
      setError("Credit Management returned incomplete data.");
      return;
    }
    setData(parsed);
    setCurrency(parsed.catalog.currency);
    setMinimumCredits(parsed.catalog.min_payg_credits);
    setMaximumCredits(parsed.catalog.max_payg_credits);
    setDailyCredits(parsed.daily_free_credits);
    setTiers(parsed.tiers.map((tier) => ({ ...tier, amount_major: tier.amount_minor / 100 })));
    setError("");
  }, []);

  useEffect(() => { void load(); }, [load]);

  const saveCatalog = async () => {
    setSavingCatalog(true);
    setError("");
    setNotice("");
    const { data: result, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: {
        action: "save_credit_catalog",
        currency,
        min_payg_credits: minimumCredits,
        max_payg_credits: maximumCredits,
        daily_free_credits: dailyCredits,
        tiers: tiers.map(({ credits, amount_major }) => ({
          credits,
          amount_minor: Math.round(amount_major * 100),
        })),
      },
    });
    setSavingCatalog(false);
    if (invokeError || result?.error) {
      setError(result?.error ?? invokeError?.message ?? "Could not save pricing settings.");
      return;
    }
    setNotice("Credit pricing and daily credit settings saved.");
    await load();
  };

  const savePlan = async () => {
    setSavingPlan(true);
    setError("");
    setNotice("");
    const slug = planDraft.slug.trim() || planDraft.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const { data: result, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: {
        action: "save_credit_plan",
        plan: {
          ...planDraft,
          slug,
          price_minor: Math.round(planDraft.price_major * 100),
        },
      },
    });
    setSavingPlan(false);
    if (invokeError || result?.error) {
      setError(result?.error ?? invokeError?.message ?? "Could not save this subscription plan.");
      return;
    }
    setNotice("Subscription plan saved.");
    setPlanDraft(emptyPlan(currency, (data?.plans.length ?? 0) + 1));
    await load();
  };

  const editPlan = (plan: SubscriptionPlan) => setPlanDraft({
    id: plan.id,
    slug: plan.slug,
    name: plan.name,
    credits_limit: plan.credits_limit,
    price_major: plan.price_minor / 100,
    currency: plan.currency,
    billing_interval: plan.billing_interval,
    interval_count: plan.interval_count,
    enabled: plan.enabled,
    sort_order: plan.sort_order,
  });

  return <div className="space-y-6">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div><h2 className="text-xl font-semibold">Credit Management</h2><p className="mt-1 text-sm text-neutral-500">Manage customer pricing, subscription plans, and current credit activity.</p></div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm disabled:opacity-50"><RefreshCw size={15} className={loading ? "animate-spin" : ""} />Refresh</button>
    </header>
    {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">{notice}</p>}
    {loading && !data ? <NetvantagePreloader statusText="Loading credit settings..." /> : <>
      <section className="grid gap-3 sm:grid-cols-3">
        <article className="rounded-lg border border-neutral-200 bg-white p-4"><p className="text-xs text-neutral-500">Active subscriptions</p><p className="mt-2 text-2xl font-semibold">{(data?.active_subscription_count ?? 0).toLocaleString()}</p></article>
        <article className="rounded-lg border border-neutral-200 bg-white p-4"><p className="text-xs text-neutral-500">Enabled subscription plans</p><p className="mt-2 text-2xl font-semibold">{(data?.plans.filter((plan) => plan.enabled).length ?? 0).toLocaleString()}</p></article>
        <article className="rounded-lg border border-neutral-200 bg-white p-4"><p className="text-xs text-neutral-500">Daily free credits</p><p className="mt-2 text-2xl font-semibold">{dailyCredits.toLocaleString()}</p></article>
      </section>

      <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
        <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Pay-as-you-go pricing &amp; free credits</h3><p className="mt-1 text-xs text-neutral-500">Tier prices are interpolated between credit thresholds; the configured limits cap user purchases.</p></header>
        <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-sm font-medium">Currency<input value={currency} onChange={(event) => setCurrency(event.target.value.toUpperCase())} maxLength={3} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Daily free credits<input type="number" min={0} max={100000} value={dailyCredits} onChange={(event) => setDailyCredits(Number(event.target.value))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Minimum PAYG credits<input type="number" min={1} value={minimumCredits} onChange={(event) => setMinimumCredits(Number(event.target.value))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Maximum PAYG credits<input type="number" min={minimumCredits} value={maximumCredits} onChange={(event) => setMaximumCredits(Number(event.target.value))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Credit threshold</th><th className="p-3">{currency} price</th><th className="p-3">Action</th></tr></thead>
            <tbody className="divide-y divide-neutral-100">{tiers.map((tier, index) => <tr key={`${tier.credits}-${index}`}>
              <td className="p-3"><input type="number" min={1} value={tier.credits} onChange={(event) => setTiers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, credits: Number(event.target.value) } : item))} className="w-full max-w-48 rounded border border-neutral-200 px-2 py-1.5" /></td>
              <td className="p-3"><input type="number" min={0.01} step="0.01" value={tier.amount_major} onChange={(event) => setTiers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, amount_major: Number(event.target.value) } : item))} className="w-full max-w-48 rounded border border-neutral-200 px-2 py-1.5" /></td>
              <td className="p-3"><button type="button" onClick={() => setTiers((current) => current.filter((_, itemIndex) => itemIndex !== index))} disabled={tiers.length <= 2} className="text-xs font-medium text-red-700 disabled:opacity-40">Remove tier</button></td>
            </tr>)}</tbody>
          </table>
        </div>
        <footer className="flex flex-wrap gap-2 border-t border-neutral-200 p-4">
          <button type="button" onClick={() => setTiers((current) => [...current, { credits: Math.max(maximumCredits, (current[current.length - 1]?.credits ?? 0) + 1), amount_minor: 0, amount_major: 0 }])} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm"><Plus size={15} />Add tier</button>
          <button type="button" onClick={() => void saveCatalog()} disabled={savingCatalog || loading} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{savingCatalog ? <Loader2 className="animate-spin" size={15} /> : <Save size={15} />}Save pricing</button>
        </footer>
      </section>

      <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
        <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Subscription plans</h3><p className="mt-1 text-xs text-neutral-500">Create or update credit allowances, prices, billing intervals, and availability.</p></header>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[850px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Plan</th><th className="p-3">Credits</th><th className="p-3">Price</th><th className="p-3">Billing interval</th><th className="p-3">Status</th><th className="p-3">Action</th></tr></thead>
            <tbody className="divide-y divide-neutral-100">{data?.plans.map((plan) => <tr key={plan.id}>
              <td className="p-3"><p className="font-medium">{plan.name}</p><p className="text-xs text-neutral-500">{plan.slug}</p></td>
              <td className="p-3">{plan.credits_limit.toLocaleString()}</td>
              <td className="p-3">{plan.currency} {(plan.price_minor / 100).toLocaleString()}</td>
              <td className="p-3">{plan.interval_count} {plan.billing_interval}{plan.interval_count === 1 ? "" : "s"}</td>
              <td className="p-3">{plan.enabled ? "Enabled" : "Disabled"}</td>
              <td className="p-3"><button type="button" onClick={() => editPlan(plan)} className="rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium">Edit</button></td>
            </tr>)}{!data?.plans.length && <tr><td colSpan={6} className="p-6 text-center text-neutral-500">No subscription plans configured.</td></tr>}</tbody>
          </table>
        </div>
        <form onSubmit={(event) => { event.preventDefault(); void savePlan(); }} className="grid gap-3 border-t border-neutral-200 p-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="flex items-center justify-between gap-2 sm:col-span-2 lg:col-span-4"><h4 className="font-semibold">{planDraft.id ? "Edit subscription plan" : "Create subscription plan"}</h4><button type="button" onClick={() => setPlanDraft(emptyPlan(currency, (data?.plans.length ?? 0) + 1))} className="text-xs font-medium text-primary-700">New plan</button></div>
          <label className="text-sm font-medium">Plan name<input required value={planDraft.name} onChange={(event) => setPlanDraft((current) => ({ ...current, name: event.target.value }))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Plan key / slug<input pattern="[a-z0-9][a-z0-9-]+" value={planDraft.slug} onChange={(event) => setPlanDraft((current) => ({ ...current, slug: event.target.value }))} placeholder="Auto-generated from name if blank" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Credits per billing period<input type="number" min={1} max={2000000000} value={planDraft.credits_limit} onChange={(event) => setPlanDraft((current) => ({ ...current, credits_limit: Number(event.target.value) }))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Price ({planDraft.currency})<input type="number" min={50} step="0.01" value={planDraft.price_major} onChange={(event) => setPlanDraft((current) => ({ ...current, price_major: Number(event.target.value) }))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Billing interval
            <select value={planDraft.billing_interval} onChange={(event) => setPlanDraft((current) => ({ ...current, billing_interval: event.target.value as BillingInterval }))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2">
              <option value="day">Day</option><option value="week">Week</option><option value="month">Month</option><option value="year">Year</option>
            </select>
          </label>
          <label className="text-sm font-medium">Interval count<input type="number" min={1} max={36} value={planDraft.interval_count} onChange={(event) => setPlanDraft((current) => ({ ...current, interval_count: Number(event.target.value) }))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="flex items-center gap-2 self-end pb-2 text-sm"><input type="checkbox" checked={planDraft.enabled} onChange={(event) => setPlanDraft((current) => ({ ...current, enabled: event.target.checked }))} />Enable plan</label>
          <button type="submit" disabled={savingPlan} className="inline-flex items-center justify-center gap-2 self-end rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{savingPlan ? <Loader2 className="animate-spin" size={15} /> : <Save size={15} />}Save plan</button>
        </form>
      </section>

      <div className="grid gap-6 xl:grid-cols-2">
        <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
          <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Active subscriptions</h3><p className="mt-1 text-xs text-neutral-500">Showing the earliest 100 active account plans.</p></header>
          <div className="max-h-96 divide-y divide-neutral-100 overflow-auto">{data?.active_subscriptions.map((item, index) => <article key={String(item.id ?? index)} className="flex flex-wrap justify-between gap-2 p-3 text-sm"><span className="font-mono text-xs">{String(item.user_id ?? "Unknown owner")}</span><span>{Number(item.credits_remaining ?? 0).toLocaleString()} / {Number(item.credits_limit ?? 0).toLocaleString()} credits</span><time className="text-xs text-neutral-500">Ends {typeof item.expires_at === "string" ? new Date(item.expires_at).toLocaleDateString() : "—"}</time></article>)}{!data?.active_subscriptions.length && <p className="p-4 text-sm text-neutral-500">No active subscriptions.</p>}</div>
        </section>
        <section className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
          <header className="border-b border-neutral-200 p-4"><h3 className="font-semibold">Recent credit transactions</h3><p className="mt-1 text-xs text-neutral-500">Latest 100 cross-account transactions.</p></header>
          <div className="max-h-96 divide-y divide-neutral-100 overflow-auto">{data?.recent_transactions.map((item, index) => <article key={String(item.id ?? index)} className="flex flex-wrap justify-between gap-2 p-3 text-sm"><div className="min-w-0"><p className="font-medium">{String(item.transaction_type ?? "Transaction")} · {Number(item.amount ?? 0).toLocaleString()} credits</p><p className="mt-1 truncate font-mono text-xs text-neutral-500">{String(item.user_id ?? "")} · {String(item.reason ?? "")}</p></div><time className="shrink-0 text-xs text-neutral-500">{typeof item.created_at === "string" ? new Date(item.created_at).toLocaleString() : "—"}</time></article>)}{!data?.recent_transactions.length && <p className="p-4 text-sm text-neutral-500">No credit transactions found.</p>}</div>
        </section>
      </div>
    </>}
  </div>;
}
