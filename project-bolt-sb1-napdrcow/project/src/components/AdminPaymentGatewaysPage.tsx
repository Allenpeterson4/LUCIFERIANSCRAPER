import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw, Save } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";

type GatewayId = "paystack" | "flutterwave" | "monnify" | "korapay" | "manual";

interface GatewaySettings {
  gateway: GatewayId;
  enabled: boolean;
  test_mode: boolean;
  currency: string;
  configured: boolean;
  test_public_key_masked: string;
  live_public_key_masked: string;
  test_secret_key_masked: string;
  live_secret_key_masked: string;
  merchant_id_masked: string;
  contract_code_masked: string;
  test_api_url: string;
  live_api_url: string;
  callback_url: string;
  webhook_url: string;
  test_public_key: string;
  live_public_key: string;
  test_secret_key: string;
  live_secret_key: string;
  merchant_id: string;
  contract_code: string;
  clear_test_public_key: boolean;
  clear_live_public_key: boolean;
  clear_test_secret_key: boolean;
  clear_live_secret_key: boolean;
  clear_merchant_id: boolean;
  clear_contract_code: boolean;
}

const gatewayNames: Record<GatewayId, string> = {
  paystack: "Paystack",
  flutterwave: "Flutterwave",
  monnify: "Monnify",
  korapay: "KoraPay",
  manual: "Manual / bank transfer",
};

const credentialFields = [
  ["test_public_key", "Test public / API key", "test_public_key_masked"],
  ["test_secret_key", "Test secret key", "test_secret_key_masked"],
  ["live_public_key", "Live public / API key", "live_public_key_masked"],
  ["live_secret_key", "Live secret key", "live_secret_key_masked"],
  ["merchant_id", "Merchant ID", "merchant_id_masked"],
  ["contract_code", "Contract code", "contract_code_masked"],
] as const;

const emptyCredentialFields = {
  test_public_key: "",
  live_public_key: "",
  test_secret_key: "",
  live_secret_key: "",
  merchant_id: "",
  contract_code: "",
  clear_test_public_key: false,
  clear_live_public_key: false,
  clear_test_secret_key: false,
  clear_live_secret_key: false,
  clear_merchant_id: false,
  clear_contract_code: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGatewayId(value: unknown): value is GatewayId {
  return value === "paystack" || value === "flutterwave" || value === "monnify" || value === "korapay" || value === "manual";
}

function parseGatewaySettings(value: unknown): GatewaySettings[] | null {
  if (!isRecord(value) || !Array.isArray(value.gateways)) return null;
  const parsed = value.gateways.map((item): GatewaySettings | null => {
    if (!isRecord(item) || !isGatewayId(item.gateway) ||
        typeof item.enabled !== "boolean" || typeof item.test_mode !== "boolean" ||
        typeof item.currency !== "string" || typeof item.configured !== "boolean" ||
        !["test_public_key_masked", "live_public_key_masked", "test_secret_key_masked", "live_secret_key_masked", "merchant_id_masked", "contract_code_masked", "test_api_url", "live_api_url", "callback_url", "webhook_url"].every((key) => typeof item[key] === "string")) return null;
    return {
      gateway: item.gateway,
      enabled: item.enabled,
      test_mode: item.test_mode,
      currency: item.currency,
      configured: item.configured,
      test_public_key_masked: String(item.test_public_key_masked),
      live_public_key_masked: String(item.live_public_key_masked),
      test_secret_key_masked: String(item.test_secret_key_masked),
      live_secret_key_masked: String(item.live_secret_key_masked),
      merchant_id_masked: String(item.merchant_id_masked),
      contract_code_masked: String(item.contract_code_masked),
      test_api_url: String(item.test_api_url),
      live_api_url: String(item.live_api_url),
      callback_url: String(item.callback_url),
      webhook_url: String(item.webhook_url),
      ...emptyCredentialFields,
    };
  });
  return parsed.every((item) => item !== null) ? parsed.filter((item): item is GatewaySettings => item !== null) : null;
}

export function AdminPaymentGatewaysPage() {
  const [gateways, setGateways] = useState<GatewaySettings[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingGateway, setSavingGateway] = useState<GatewayId | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: { action: "payment_gateway_settings" },
    });
    setLoading(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Could not load Payment Gateways.");
      return;
    }
    const parsed = parseGatewaySettings(data);
    if (!parsed) {
      setError("Payment Gateway settings returned incomplete data.");
      return;
    }
    setGateways(parsed);
    setError("");
  }, []);

  useEffect(() => { void load(); }, [load]);

  const updateGateway = (gateway: GatewayId, update: Partial<GatewaySettings>) => {
    setGateways((current) => current.map((item) => item.gateway === gateway ? { ...item, ...update } : item));
  };

  const save = async (item: GatewaySettings) => {
    setSavingGateway(item.gateway);
    setError("");
    setNotice("");
    const { data, error: invokeError } = await supabase.functions.invoke("admin-console", {
      body: {
        action: "save_payment_gateway",
        gateway: item.gateway,
        enabled: item.enabled,
        test_mode: item.test_mode,
        currency: item.currency,
        test_public_key: item.test_public_key,
        live_public_key: item.live_public_key,
        test_secret_key: item.test_secret_key,
        live_secret_key: item.live_secret_key,
        merchant_id: item.merchant_id,
        contract_code: item.contract_code,
        clear_test_public_key: item.clear_test_public_key,
        clear_live_public_key: item.clear_live_public_key,
        clear_test_secret_key: item.clear_test_secret_key,
        clear_live_secret_key: item.clear_live_secret_key,
        clear_merchant_id: item.clear_merchant_id,
        clear_contract_code: item.clear_contract_code,
        test_api_url: item.test_api_url,
        live_api_url: item.live_api_url,
        callback_url: item.callback_url,
        webhook_url: item.webhook_url,
      },
    });
    setSavingGateway(null);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? `Could not save ${gatewayNames[item.gateway]} settings.`);
      return;
    }
    setNotice(`${gatewayNames[item.gateway]} settings saved.`);
    await load();
  };

  return <div className="space-y-6">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div><h2 className="text-xl font-semibold">Payment Gateways</h2><p className="mt-1 text-sm text-neutral-500">Enable checkout methods, select test or live mode, and manage provider credentials.</p></div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm disabled:opacity-50"><RefreshCw size={15} className={loading ? "animate-spin" : ""} />Refresh</button>
    </header>
    {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">{notice}</p>}
    {loading && gateways.length === 0 ? <NetvantagePreloader statusText="Loading payment gateway settings..." /> : <div className="space-y-5">
      {gateways.map((item) => <form key={item.gateway} onSubmit={(event) => { event.preventDefault(); void save(item); }} className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4">
          <div><h3 className="font-semibold">{gatewayNames[item.gateway]}</h3><p className="mt-1 text-xs text-neutral-500">{item.configured ? "Credentials configured" : item.gateway === "manual" ? "Bank details must also be set in Site & Global Settings" : "No active credentials detected"}</p></div>
          <div className="flex flex-wrap items-center gap-4">
            {item.gateway !== "manual" && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={item.test_mode} onChange={(event) => updateGateway(item.gateway, { test_mode: event.target.checked })} />Test mode</label>}
            <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={item.enabled} onChange={(event) => updateGateway(item.gateway, { enabled: event.target.checked })} />Enabled</label>
          </div>
        </header>
        {item.gateway !== "manual" && <div className="grid gap-4 p-4 sm:grid-cols-2">
          {credentialFields.map(([key, label, maskKey]) => <label key={key} className="min-w-0 text-sm font-medium">
            <span className="flex flex-wrap items-center justify-between gap-2"><span>{label}</span>{item[maskKey] && <span className="font-mono text-xs font-normal text-neutral-500">{item[maskKey]}</span>}</span>
            <input type="password" autoComplete="new-password" value={item[key]} onChange={(event) => updateGateway(item.gateway, { [key]: event.target.value, [`clear_${key}`]: false })} placeholder={item[maskKey] ? "Saved securely; leave blank to keep current" : "Enter credential"} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" />
            {item[maskKey] && <button type="button" onClick={() => updateGateway(item.gateway, { [`clear_${key}`]: !item[`clear_${key}` as keyof GatewaySettings] })} className={`mt-1 text-xs ${item[`clear_${key}` as keyof GatewaySettings] ? "text-red-700" : "text-neutral-500 hover:text-red-700"}`}>{item[`clear_${key}` as keyof GatewaySettings] ? "Credential will be cleared on save" : "Clear saved credential"}</button>}
          </label>)}
          <label className="text-sm font-medium">Currency<input value={item.currency} maxLength={3} onChange={(event) => updateGateway(item.gateway, { currency: event.target.value.toUpperCase() })} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Test API URL<input value={item.test_api_url} onChange={(event) => updateGateway(item.gateway, { test_api_url: event.target.value })} placeholder="Provider default if blank" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Live API URL<input value={item.live_api_url} onChange={(event) => updateGateway(item.gateway, { live_api_url: event.target.value })} placeholder="Provider default if blank" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Checkout callback URL<input value={item.callback_url} onChange={(event) => updateGateway(item.gateway, { callback_url: event.target.value })} placeholder="Uses application checkout return URL if blank" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
          <label className="text-sm font-medium">Webhook URL<input value={item.webhook_url} onChange={(event) => updateGateway(item.gateway, { webhook_url: event.target.value })} placeholder="Webhook endpoint configured in provider dashboard" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2" /></label>
        </div>}
        {item.gateway === "manual" && <div className="p-4 text-sm text-neutral-500">Bank account details are configured separately in Site &amp; Global Settings. Checkout displays manual transfer only when those details are present and this method is enabled.</div>}
        <footer className="flex justify-end border-t border-neutral-200 p-4">
          <button type="submit" disabled={savingGateway === item.gateway} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{savingGateway === item.gateway ? <Loader2 className="animate-spin" size={15} /> : <Save size={15} />}Save {gatewayNames[item.gateway]}</button>
        </footer>
      </form>)}
    </div>}
  </div>;
}
