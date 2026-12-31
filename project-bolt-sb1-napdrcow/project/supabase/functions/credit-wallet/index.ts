import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Paystack-Signature",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface PaygTier {
  credits: number;
  amount_minor: number;
}

interface CreditPlan {
  id: string;
  slug: string;
  name: string;
  credits_limit: number;
  price_minor: number;
  currency: string;
  billing_interval: "day" | "week" | "month" | "year";
  interval_count: number;
}

interface GatewaySettings {
  gateway: string;
  enabled: boolean;
  test_mode: boolean;
  test_public_key: string;
  live_public_key: string;
  test_secret_key: string;
  live_secret_key: string;
  merchant_id: string;
  contract_code: string;
  test_api_url: string;
  live_api_url: string;
  currency: string;
  callback_url: string;
  webhook_url: string;
}

const defaultPaygTiers: PaygTier[] = [
  { credits: 1000, amount_minor: 100000 },
  { credits: 5000, amount_minor: 400000 },
  { credits: 10000, amount_minor: 700000 },
  { credits: 25000, amount_minor: 1500000 },
  { credits: 50000, amount_minor: 2800000 },
  { credits: 100000, amount_minor: 5200000 },
  { credits: 250000, amount_minor: 12500000 },
];

type PaymentGateway = "paystack" | "flutterwave" | "monnify" | "korapay";

const paymentGateways = new Set<PaymentGateway>(["paystack", "flutterwave", "monnify", "korapay"]);

function priceForCreditsMinor(credits: number, tiers: PaygTier[]): number {
  for (let index = 1; index < tiers.length; index += 1) {
    const lower = tiers[index - 1];
    const upper = tiers[index];
    if (credits <= upper.credits) {
      const progress = (credits - lower.credits) / (upper.credits - lower.credits);
      return Math.ceil(lower.amount_minor + progress * (upper.amount_minor - lower.amount_minor));
    }
  }
  const lower = tiers[tiers.length - 2];
  const upper = tiers[tiers.length - 1];
  const rate = (upper.amount_minor - lower.amount_minor) / (upper.credits - lower.credits);
  return Math.ceil(upper.amount_minor + (credits - upper.credits) * rate);
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifySignature(payload: string, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const expected = bytesToHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  if (expected.length !== signature.length) return false;
  let mismatch = 0;
  for (let index = 0; index < expected.length; index++) mismatch |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  return mismatch === 0;
}

function callbackUrl(appUrl: string, reference: string, customCallbackUrl: string): string {
  const callback = new URL(customCallbackUrl || "/", appUrl);
  callback.searchParams.set("wallet_reference", reference);
  return callback.toString();
}

async function loadCreditCatalog(supabase: ReturnType<typeof createClient>) {
  const [settings, tiers, plans] = await Promise.all([
    supabase.from("credit_catalog_settings").select("currency,min_payg_credits,max_payg_credits").eq("id", 1).maybeSingle(),
    supabase.from("credit_payg_tiers").select("credits,amount_minor").order("credits", { ascending: true }),
    supabase.from("credit_subscription_plans")
      .select("id,slug,name,credits_limit,price_minor,currency,billing_interval,interval_count")
      .eq("enabled", true).order("sort_order").order("created_at", { ascending: true }),
  ]);
  if (settings.error || tiers.error || plans.error) throw new Error("Credit pricing is temporarily unavailable.");
  return {
    currency: settings.data?.currency ?? "NGN",
    minCredits: settings.data?.min_payg_credits ?? 1000,
    maxCredits: settings.data?.max_payg_credits ?? 2000000,
    tiers: (tiers.data as PaygTier[] | null) ?? defaultPaygTiers,
    plans: (plans.data as CreditPlan[] | null) ?? [],
  };
}

async function readGatewaySettings(
  supabase: ReturnType<typeof createClient>,
  gateway: string,
): Promise<GatewaySettings | null> {
  const { data, error } = await supabase.from("payment_gateway_settings")
    .select("gateway,enabled,test_mode,test_public_key,live_public_key,test_secret_key,live_secret_key,merchant_id,contract_code,test_api_url,live_api_url,currency,callback_url,webhook_url")
    .eq("gateway", gateway).maybeSingle();
  if (error) throw new Error("Payment gateway configuration is unavailable.");
  return (data as GatewaySettings | null) ?? null;
}

function gatewayCredentials(gateway: PaymentGateway, settings: GatewaySettings | null) {
  const testMode = settings?.test_mode ?? true;
  if (gateway === "paystack") {
    return {
      secret: (testMode ? settings?.test_secret_key : settings?.live_secret_key) || Deno.env.get("PAYSTACK_SECRET_KEY") || "",
      publicKey: testMode ? settings?.test_public_key ?? "" : settings?.live_public_key ?? "",
    };
  }
  if (gateway === "flutterwave") {
    return {
      secret: (testMode ? settings?.test_secret_key : settings?.live_secret_key) || Deno.env.get("FLUTTERWAVE_SECRET_KEY") || "",
      publicKey: testMode ? settings?.test_public_key ?? "" : settings?.live_public_key ?? "",
    };
  }
  if (gateway === "monnify") {
    return {
      secret: (testMode ? settings?.test_secret_key : settings?.live_secret_key) || Deno.env.get("MONNIFY_SECRET_KEY") || "",
      publicKey: (testMode ? settings?.test_public_key : settings?.live_public_key) || Deno.env.get("MONNIFY_API_KEY") || "",
    };
  }
  return {
    secret: (testMode ? settings?.test_secret_key : settings?.live_secret_key) || Deno.env.get("KORAPAY_SECRET_KEY") || "",
    publicKey: testMode ? settings?.test_public_key ?? "" : settings?.live_public_key ?? "",
  };
}

function gatewayApiBaseUrl(gateway: PaymentGateway, settings: GatewaySettings | null): string {
  const configuredUrl = settings
    ? (settings.test_mode ? settings.test_api_url : settings.live_api_url)
    : "";
  const defaults: Record<PaymentGateway, string> = {
    paystack: "https://api.paystack.co",
    flutterwave: "https://api.flutterwave.com",
    monnify: settings?.test_mode ? "https://sandbox.monnify.com" : "https://api.monnify.com",
    korapay: settings?.test_mode
      ? Deno.env.get("KORAPAY_TEST_API_URL") ?? "https://api.korapay.com"
      : "https://api.korapay.com",
  };
  const environmentUrl = !settings && gateway === "monnify" ? Deno.env.get("MONNIFY_API_URL") : undefined;
  return (configuredUrl || environmentUrl || defaults[gateway]).replace(/\/$/, "");
}

function settingsForPayment(
  settings: GatewaySettings | null,
  testMode: boolean | null | undefined,
  apiUrl: string | null | undefined,
): GatewaySettings | null {
  if (!settings || testMode === null || testMode === undefined) return settings;
  return {
    ...settings,
    test_mode: testMode,
    ...(testMode ? { test_api_url: apiUrl ?? "" } : { live_api_url: apiUrl ?? "" }),
  };
}

async function getPaymentOptions(
  supabase: ReturnType<typeof createClient>,
  currency: string,
) {
  const [{ data: settings, error }, { data: funding, error: fundingError }] = await Promise.all([
    supabase.from("payment_gateway_settings").select("*"),
    supabase.from("wallet_funding_settings").select("bank_name,account_number,account_name").eq("id", 1).maybeSingle(),
  ]);
  if (error || fundingError) throw new Error("Payment methods are temporarily unavailable.");
  const configuredSettings = new Map((settings ?? []).map((item) => [item.gateway, item as GatewaySettings]));
  const gateways = [...paymentGateways].flatMap((gateway) => {
    const setting = configuredSettings.get(gateway) ?? null;
    const credentials = gatewayCredentials(gateway, setting);
    const isConfigured = gateway === "monnify"
      ? Boolean(credentials.secret && credentials.publicKey && (setting?.contract_code || Deno.env.get("MONNIFY_CONTRACT_CODE")))
      : Boolean(credentials.secret);
    const enabled = setting ? setting.enabled && isConfigured : isConfigured;
    return enabled ? [{ id: gateway, label: gateway === "korapay" ? "KoraPay" : gateway[0].toUpperCase() + gateway.slice(1) }] : [];
  });
  const manualSettings = configuredSettings.get("manual");
  const manualConfigured = Boolean(funding?.bank_name && funding.account_number && funding.account_name);
  const manualEnabled = manualSettings ? manualSettings.enabled && manualConfigured : manualConfigured;
  return {
    gateways,
    manual_enabled: manualEnabled,
    currency,
  };
}

async function initializeGatewayPayment(
  gateway: PaymentGateway,
  gatewaySettings: GatewaySettings | null,
  reference: string,
  amountMinor: number,
  amountMajor: number,
  currency: string,
  email: string,
  name: string,
  appUrl: string,
  credits: number,
  bundleType: string,
): Promise<string> {
  const redirectUrl = callbackUrl(appUrl, reference, gatewaySettings?.callback_url ?? "");
  const credentials = gatewayCredentials(gateway, gatewaySettings);
  const apiBaseUrl = gatewayApiBaseUrl(gateway, gatewaySettings);
  if (gateway === "paystack") {
    const secret = credentials.secret;
    if (!secret) throw new Error("Paystack is not configured.");
    const response = await fetch(`${apiBaseUrl}/transaction/initialize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        email, amount: amountMinor, currency, reference, callback_url: redirectUrl,
        metadata: { credits, bundle_type: bundleType },
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.status || !result.data?.authorization_url) throw new Error("Paystack could not initialize this payment.");
    return result.data.authorization_url;
  }

  if (gateway === "flutterwave") {
    const secret = credentials.secret;
    if (!secret) throw new Error("Flutterwave is not configured.");
    const response = await fetch(`${apiBaseUrl}/v3/payments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tx_ref: reference, amount: amountMajor, currency, redirect_url: redirectUrl,
        customer: { email, name },
        meta: { credits, bundle_type: bundleType },
        customizations: { title: "NetVantage credits", description: `${credits.toLocaleString()} wallet credits` },
      }),
    });
    const result = await response.json();
    if (!response.ok || result.status !== "success" || !result.data?.link) throw new Error("Flutterwave could not initialize this payment.");
    return result.data.link;
  }

  if (gateway === "monnify") {
    const apiKey = credentials.publicKey;
    const secret = credentials.secret;
    const contractCode = gatewaySettings?.contract_code || Deno.env.get("MONNIFY_CONTRACT_CODE");
    if (!apiKey || !secret || !contractCode) throw new Error("Monnify is not configured.");
    const authResponse = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST", headers: { Authorization: `Basic ${btoa(`${apiKey}:${secret}`)}` },
    });
    const authResult = await authResponse.json();
    const accessToken = authResult.responseBody?.accessToken;
    if (!authResponse.ok || !accessToken) throw new Error("Monnify authentication failed.");
    const response = await fetch(`${apiBaseUrl}/api/v1/merchant/transactions/init-transaction`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: amountMajor,
        customerName: name || email,
        customerEmail: email,
        paymentReference: reference,
        paymentDescription: `${credits.toLocaleString()} NetVantage wallet credits`,
        currencyCode: currency,
        contractCode,
        redirectUrl,
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.requestSuccessful || !result.responseBody?.checkoutUrl) throw new Error("Monnify could not initialize this payment.");
    return result.responseBody.checkoutUrl;
  }

  const secret = credentials.secret;
  if (!secret) throw new Error("KoraPay is not configured.");
  const response = await fetch(`${apiBaseUrl}/merchant/api/v1/charges/initialize`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reference,
      amount: amountMajor,
      currency,
      redirect_url: redirectUrl,
      customer: { name: name || email, email },
      metadata: { credits, bundle_type: bundleType },
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.status || !result.data?.checkout_url) throw new Error("KoraPay could not initialize this payment.");
  return result.data.checkout_url;
}

async function verifyGatewayPayment(
  gateway: PaymentGateway,
  gatewaySettings: GatewaySettings | null,
  reference: string,
) {
  const credentials = gatewayCredentials(gateway, gatewaySettings);
  const apiBaseUrl = gatewayApiBaseUrl(gateway, gatewaySettings);
  if (gateway === "paystack") {
    const secret = credentials.secret;
    if (!secret) throw new Error("Paystack is not configured.");
    const response = await fetch(`${apiBaseUrl}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const result = await response.json();
    const payment = result.data;
    if (!response.ok || !result.status || payment?.status !== "success" || payment.reference !== reference) throw new Error("Payment is not confirmed yet. Please check again shortly.");
    return { id: String(payment.id), amount: Number(payment.amount), currency: String(payment.currency) };
  }

  if (gateway === "flutterwave") {
    const secret = credentials.secret;
    if (!secret) throw new Error("Flutterwave is not configured.");
    const response = await fetch(`${apiBaseUrl}/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const result = await response.json();
    const payment = result.data;
    if (!response.ok || result.status !== "success" || payment?.status !== "successful" || payment.tx_ref !== reference) throw new Error("Payment is not confirmed yet. Please check again shortly.");
    return { id: String(payment.id), amount: Math.round(Number(payment.amount) * 100), currency: String(payment.currency) };
  }

  if (gateway === "monnify") {
    const apiKey = credentials.publicKey;
    const secret = credentials.secret;
    if (!apiKey || !secret) throw new Error("Monnify is not configured.");
    const authResponse = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: "POST", headers: { Authorization: `Basic ${btoa(`${apiKey}:${secret}`)}` },
    });
    const authResult = await authResponse.json();
    const accessToken = authResult.responseBody?.accessToken;
    if (!authResponse.ok || !accessToken) throw new Error("Monnify authentication failed.");
    const response = await fetch(`${apiBaseUrl}/api/v1/merchant/transactions/query?paymentReference=${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json();
    const payment = result.responseBody;
    if (!response.ok || !result.requestSuccessful || payment?.paymentStatus !== "PAID" || payment.paymentReference !== reference) throw new Error("Payment is not confirmed yet. Please check again shortly.");
    return { id: String(payment.transactionReference), amount: Math.round(Number(payment.amountPaid) * 100), currency: String(payment.currencyCode) };
  }

  const secret = credentials.secret;
  if (!secret) throw new Error("KoraPay is not configured.");
  const response = await fetch(`${apiBaseUrl}/merchant/api/v1/charges/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  const result = await response.json();
  const payment = result.data;
  if (!response.ok || !result.status || payment?.status !== "success" || payment.reference !== reference) throw new Error("Payment is not confirmed yet. Please check again shortly.");
  return { id: String(payment.payment_reference ?? payment.reference), amount: Math.round(Number(payment.amount) * 100), currency: String(payment.currency) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return jsonResponse({ error: "Wallet payments are not configured." }, 503);

  const supabase = createClient(supabaseUrl, serviceKey);

  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-paystack-signature");
    if (signature) {
      const event = JSON.parse(rawBody);
      const reference = typeof event.data?.reference === "string" ? event.data.reference : "";
      const { data: payment } = reference
        ? await supabase.from("wallet_payments").select("gateway_test_mode,gateway_api_url")
          .eq("reference", reference).eq("gateway", "paystack").maybeSingle()
        : { data: null };
      const configured = await readGatewaySettings(supabase, "paystack");
      const gatewaySettings = settingsForPayment(configured, payment?.gateway_test_mode, payment?.gateway_api_url);
      const secret = gatewayCredentials("paystack", gatewaySettings).secret;
      if (!secret) return jsonResponse({ error: "Paystack is not configured." }, 503);
      if (!await verifySignature(rawBody, signature, secret)) return jsonResponse({ error: "Invalid webhook signature." }, 401);
      if (event.event !== "charge.success" || typeof event.data?.reference !== "string") {
        return jsonResponse({ received: true });
      }

      const verification = await fetch(`${gatewayApiBaseUrl("paystack", gatewaySettings)}/transaction/verify/${encodeURIComponent(event.data.reference)}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      const verified = await verification.json();
      if (!verification.ok || !verified.status || verified.data?.status !== "success" ||
          verified.data?.reference !== event.data.reference) {
        return jsonResponse({ error: "Could not verify Paystack payment." }, 502);
      }
      const { error } = await supabase.rpc("confirm_wallet_payment", {
        p_reference: verified.data.reference,
        p_gateway_transaction_id: String(verified.data.id),
        p_amount_minor: verified.data.amount,
        p_currency: verified.data.currency,
      });
      if (error) return jsonResponse({ error: "Could not apply wallet payment." }, 500);
      return jsonResponse({ received: true });
    }

    const authorization = req.headers.get("Authorization");
    if (!authorization) return jsonResponse({ error: "Sign in to fund your wallet." }, 401);
    const token = authorization.replace(/^Bearer\s+/i, "");
    const { data: userData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !userData.user) return jsonResponse({ error: "Your session has expired." }, 401);
    const user = userData.user;

    const body = JSON.parse(rawBody);
    if (body.action === "options") {
      const catalog = await loadCreditCatalog(supabase);
      const paymentOptions = await getPaymentOptions(supabase, catalog.currency);
      return jsonResponse({
        ...catalog,
        ...paymentOptions,
      });
    }

    if (body.action === "manual_deposit") {
      const catalog = await loadCreditCatalog(supabase);
      const credits = Number(body.credits);
      const proofPath = typeof body.proofPath === "string" ? body.proofPath : "";
      if (!Number.isInteger(credits) || credits < catalog.minCredits || credits > catalog.maxCredits) {
        return jsonResponse({ error: `Choose between ${catalog.minCredits.toLocaleString()} and ${catalog.maxCredits.toLocaleString()} credits.` }, 400);
      }
      if (!proofPath.startsWith(`${user.id}/`) || proofPath.includes("..")) {
        return jsonResponse({ error: "Upload a valid proof of payment first." }, 400);
      }
      const { data: fundingSettings } = await supabase.from("wallet_funding_settings")
        .select("bank_name,account_number,account_name").eq("id", 1).maybeSingle();
      if (!fundingSettings?.bank_name || !fundingSettings.account_number || !fundingSettings.account_name) {
        return jsonResponse({ error: "Manual bank funding is not configured yet." }, 503);
      }
      const paymentOptions = await getPaymentOptions(supabase, catalog.currency);
      if (!paymentOptions.manual_enabled) return jsonResponse({ error: "Manual bank funding is currently disabled." }, 409);
      const { data: proof, error: proofError } = await supabase.storage.from("wallet-payment-proofs").createSignedUrl(proofPath, 60);
      if (proofError || !proof?.signedUrl) return jsonResponse({ error: "The uploaded proof could not be found." }, 400);

      const amountMinor = priceForCreditsMinor(credits, catalog.tiers);
      const reference = `mh_manual_${crypto.randomUUID()}`;
      const { error: insertError } = await supabase.from("wallet_payments").insert({
        reference,
        user_id: user.id,
        gateway: "manual",
        bundle_type: "bundle",
        amount_minor: amountMinor,
        currency: catalog.currency,
        credits,
        status: "pending",
        proof_path: proofPath,
      });
      if (insertError) return jsonResponse({ error: "Could not submit the bank transfer for review." }, 500);
      return jsonResponse({ success: true, reference, status: "pending", message: "Proof submitted for administrator review." });
    }

    if (body.action === "initialize") {
      const bundleType = body.bundleType === "monthly" ? "monthly" : "bundle";
      const gateway = typeof body.gateway === "string" && paymentGateways.has(body.gateway as PaymentGateway)
        ? body.gateway as PaymentGateway
        : "paystack";
      const catalog = await loadCreditCatalog(supabase);
      const settings = await readGatewaySettings(supabase, gateway);
      const paymentOptions = await getPaymentOptions(supabase, catalog.currency);
      if (!paymentOptions.gateways.some((option) => option.id === gateway)) {
        return jsonResponse({ error: `${gateway} is not enabled or configured for checkout.` }, 409);
      }
      const currency = settings?.currency ?? (gateway === "paystack"
        ? Deno.env.get("PAYSTACK_CURRENCY")
        : null) ?? catalog.currency;
      const appUrl = Deno.env.get("APP_URL");
      const requestedCredits = Number(body.credits);
      let amountMinor: number;
      let credits: number;
      let planId: string | null = null;
      let subscriptionInterval = "day";
      let subscriptionIntervalCount = 30;
      if (bundleType === "monthly") {
        const requestedPlanId = typeof body.planId === "string" ? body.planId : "";
        const plan = catalog.plans.find((item) => item.id === requestedPlanId)
          ?? (!requestedPlanId ? catalog.plans.find((item) => item.slug === "monthly-unlimited") : undefined);
        if (!plan) return jsonResponse({ error: "Choose an enabled subscription plan." }, 400);
        if (plan.currency.toUpperCase() !== currency.toUpperCase()) {
          return jsonResponse({ error: `This gateway is configured for ${currency}; choose a ${currency} plan or configure the gateway currency.` }, 409);
        }
        if (body.amountMinor !== undefined && Number(body.amountMinor) !== plan.price_minor) {
          return jsonResponse({ error: "The subscription plan price changed. Refresh checkout and try again." }, 409);
        }
        amountMinor = plan.price_minor;
        credits = plan.credits_limit;
        planId = plan.id;
        subscriptionInterval = plan.billing_interval;
        subscriptionIntervalCount = plan.interval_count;
      } else {
        if (catalog.currency.toUpperCase() !== currency.toUpperCase()) {
          return jsonResponse({ error: `This gateway is configured for ${currency}; configure it to use ${catalog.currency} for credit purchases.` }, 409);
        }
        if (!Number.isInteger(requestedCredits) || requestedCredits < catalog.minCredits || requestedCredits > catalog.maxCredits) {
          return jsonResponse({ error: `Choose between ${catalog.minCredits.toLocaleString()} and ${catalog.maxCredits.toLocaleString()} Pay As You Go credits.` }, 400);
        }
        amountMinor = priceForCreditsMinor(requestedCredits, catalog.tiers);
        if (body.amountMinor !== undefined && Number(body.amountMinor) !== amountMinor) {
          return jsonResponse({ error: "The Pay As You Go price does not match the credit amount." }, 400);
        }
        if (body.amount !== undefined && Number(body.amount) !== amountMinor / 100) {
          return jsonResponse({ error: "The Pay As You Go price does not match the credit amount." }, 400);
        }
        credits = requestedCredits;
      }
      const amountMajor = amountMinor / 100;
      if (!Number.isFinite(amountMajor) || amountMajor < 50 || amountMajor > 10000000) {
        return jsonResponse({ error: "Enter a whole-number wallet amount between 50 and 10,000,000." }, 400);
      }
      if (!appUrl) {
        return jsonResponse({ error: "Set APP_URL before enabling wallet funding." }, 503);
      }

      const reference = `mh_${crypto.randomUUID()}`;
      if (!Number.isSafeInteger(credits) || credits < 1 || credits > 2000000000) {
        return jsonResponse({ error: "The selected amount exceeds the configured wallet credit limit." }, 400);
      }
      const gatewayApiUrl = settings
        ? (settings.test_mode ? settings.test_api_url : settings.live_api_url) || null
        : null;
      const { error: insertError } = await supabase.from("wallet_payments").insert({
        reference,
        user_id: user.id,
        gateway,
        bundle_type: bundleType,
        amount_minor: amountMinor,
        currency,
        credits,
        plan_id: planId,
        subscription_interval: subscriptionInterval,
        subscription_interval_count: subscriptionIntervalCount,
        gateway_test_mode: settings?.test_mode ?? null,
        gateway_api_url: gatewayApiUrl,
        status: "pending",
      });
      if (insertError) return jsonResponse({ error: "Could not create wallet payment." }, 500);

      let checkoutUrl: string;
      try {
        checkoutUrl = await initializeGatewayPayment(
          gateway,
          settings,
          reference,
          amountMinor,
          amountMajor,
          currency,
          user.email ?? "",
          String(user.user_metadata?.full_name ?? user.user_metadata?.username ?? ""),
          appUrl,
          credits,
          bundleType,
        );
      } catch (gatewayError) {
        await supabase.from("wallet_payments").update({ status: "failed" }).eq("reference", reference).eq("user_id", user.id);
        return jsonResponse({ error: gatewayError instanceof Error ? gatewayError.message : "Could not initialize payment." }, 502);
      }
      return jsonResponse({ authorization_url: checkoutUrl, reference, credits, amount: amountMajor, currency, gateway });
    }

    if (body.action === "verify") {
      const reference = typeof body.reference === "string" ? body.reference : "";
      if (!reference) return jsonResponse({ error: "A payment reference is required." }, 400);
      const { data: payment, error: paymentError } = await supabase.from("wallet_payments")
        .select("reference,status,user_id,gateway,amount_minor,currency,gateway_test_mode,gateway_api_url")
        .eq("reference", reference).eq("user_id", user.id).maybeSingle();
      if (paymentError || !payment) return jsonResponse({ error: "Wallet payment not found." }, 404);
      if (payment.gateway === "manual") return jsonResponse({ error: "Manual bank deposits are credited after administrator review." }, 409);
      if (payment.status === "paid") {
        const { data: balance } = await supabase.rpc("get_my_credit_balance");
        return jsonResponse({ success: true, already_applied: true, balance: Array.isArray(balance) ? balance[0] : balance });
      }

      const gateway = payment.gateway as PaymentGateway;
      const configured = await readGatewaySettings(supabase, gateway);
      const gatewaySettings = settingsForPayment(configured, payment.gateway_test_mode, payment.gateway_api_url);
      let verified: { id: string; amount: number; currency: string };
      try {
        verified = await verifyGatewayPayment(gateway, gatewaySettings, reference);
      } catch (verificationError) {
        return jsonResponse({ error: verificationError instanceof Error ? verificationError.message : "Payment is not confirmed yet." }, 409);
      }
      if (verified.amount !== Number(payment.amount_minor) || verified.currency.toUpperCase() !== payment.currency.toUpperCase()) {
        return jsonResponse({ error: "Verified payment amount or currency does not match." }, 409);
      }
      const { data: balance, error: applyError } = await supabase.rpc("confirm_wallet_payment", {
        p_reference: reference,
        p_gateway_transaction_id: verified.id,
        p_amount_minor: verified.amount,
        p_currency: verified.currency,
      });
      if (applyError) return jsonResponse({ error: "Could not apply wallet payment." }, 500);
      return jsonResponse({ success: true, balance: Array.isArray(balance) ? balance[0] : balance });
    }

    return jsonResponse({ error: "Unknown wallet action." }, 400);
  } catch (error) {
    console.error("Wallet payment failed:", error);
    return jsonResponse({
      error: error instanceof Error ? error.message : "Wallet payment could not be completed.",
    }, 500);
  }
});