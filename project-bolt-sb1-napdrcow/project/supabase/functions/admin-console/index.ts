import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const SEARCH_SECRET_NAMES = ["google_maps_api_key", "google_cse_api_key", "google_cse_id"] as const;
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAYMENT_GATEWAYS = ["paystack", "flutterwave", "monnify", "korapay", "manual"] as const;
const CREDIT_INTERVALS = ["day", "week", "month", "year"] as const;
const PAYMENT_GATEWAY_API_HOSTS: Record<string, string[]> = {
  paystack: ["api.paystack.co"],
  flutterwave: ["api.flutterwave.com"],
  monnify: ["api.monnify.com", "sandbox.monnify.com"],
  korapay: ["api.korapay.com"],
};

function maskSecret(value: string): string {
  return value ? `****${value.slice(-4)}` : "";
}

function readGatewayEnvironment(gateway: string) {
  if (gateway === "paystack") return Deno.env.get("PAYSTACK_SECRET_KEY") ?? "";
  if (gateway === "flutterwave") return Deno.env.get("FLUTTERWAVE_SECRET_KEY") ?? "";
  if (gateway === "monnify") {
    return Deno.env.get("MONNIFY_API_KEY") && Deno.env.get("MONNIFY_SECRET_KEY") && Deno.env.get("MONNIFY_CONTRACT_CODE")
      ? "configured"
      : "";
  }
  if (gateway === "korapay") return Deno.env.get("KORAPAY_SECRET_KEY") ?? "";
  return "";
}

async function getSearchServiceStatus() {
  const serviceClient = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data } = await serviceClient.from("search_service_secrets").select("name").in("name", [...SEARCH_SECRET_NAMES]);
  const configured = new Set((data ?? []).map((item) => item.name));
  const mapsEnvironment = Boolean(Deno.env.get("GOOGLE_MAPS_API_KEY"));
  const cseEnvironment = Boolean(Deno.env.get("GOOGLE_CSE_API_KEY"));
  const cseIdEnvironment = Boolean(Deno.env.get("GOOGLE_CSE_ID"));
  const mapsDatabase = configured.has("google_maps_api_key");
  const cseDatabase = configured.has("google_cse_api_key");
  const cseIdDatabase = configured.has("google_cse_id");
  return {
    google_maps_api_key: mapsDatabase || mapsEnvironment,
    google_cse_api_key: cseDatabase || cseEnvironment,
    google_cse_id: cseIdDatabase || cseIdEnvironment,
    google_maps_api_key_source: mapsDatabase ? "database" : mapsEnvironment ? "environment" : "none",
    google_cse_api_key_source: cseDatabase ? "database" : cseEnvironment ? "environment" : "none",
    google_cse_id_source: cseIdDatabase ? "database" : cseIdEnvironment ? "environment" : "none",
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return response({ error: "Method not allowed." }, 405);

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );
    const authorization = req.headers.get("Authorization");
    if (!authorization) return response({ error: "Sign in to continue." }, 401);
    const { data: userData, error: authError } = await supabase.auth.getUser(authorization.replace(/^Bearer\s+/i, ""));
    if (authError || !userData.user) return response({ error: "Your session has expired." }, 401);
    const actorId = userData.user.id;
    const { data: adminRole } = await supabase.from("user_roles")
      .select("user_id").eq("user_id", actorId).eq("role", "admin").maybeSingle();
    if (!adminRole) return response({ error: "Administrator access is required." }, 403);

    const body = await req.json();
    if (body.action === "update_wallet_funding_settings") {
      const bankName = typeof body.bank_name === "string" ? body.bank_name.trim().slice(0, 100) : "";
      const accountNumber = typeof body.account_number === "string" ? body.account_number.replace(/\s+/g, "").slice(0, 34) : "";
      const accountName = typeof body.account_name === "string" ? body.account_name.trim().slice(0, 120) : "";
      if (!bankName || !accountNumber || !accountName || !/^[0-9]{6,34}$/.test(accountNumber)) {
        return response({ error: "Enter a bank name, valid account number, and account name." }, 400);
      }
      const { data: settings, error } = await supabase.from("wallet_funding_settings").upsert({
        id: 1, bank_name: bankName, account_number: accountNumber, account_name: accountName,
        updated_by: actorId, updated_at: new Date().toISOString(),
      }).select("bank_name,account_number,account_name,updated_at").single();
      if (error || !settings) return response({ error: "Could not save manual funding bank details." }, 500);
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "update_wallet_funding_settings",
        details: { bank_name: bankName, account_number_last4: accountNumber.slice(-4) },
      });
      return response({ settings });
    }

    if (body.action === "manual_deposits") {
      const { data: deposits, error } = await supabase.from("wallet_payments")
        .select("reference,user_id,amount_minor,currency,credits,created_at,proof_path")
        .eq("gateway", "manual").eq("status", "pending")
        .order("created_at", { ascending: true }).limit(100);
      if (error) return response({ error: "Could not load manual deposits." }, 500);
      const results = await Promise.all((deposits ?? []).map(async (deposit) => {
        const [{ data: authUser }, proofResult] = await Promise.all([
          supabase.auth.admin.getUserById(deposit.user_id),
          deposit.proof_path
            ? supabase.storage.from("wallet-payment-proofs").createSignedUrl(deposit.proof_path, 600)
            : Promise.resolve({ data: null, error: null }),
        ]);
        return {
          ...deposit,
          user_email: authUser.user?.email ?? "Unknown account",
          proof_url: proofResult.data?.signedUrl ?? null,
        };
      }));
      return response({ deposits: results });
    }

    if (body.action === "review_manual_deposit") {
      const reference = typeof body.reference === "string" ? body.reference : "";
      const decision = body.decision === "approve" || body.decision === "reject" ? body.decision : "";
      const reviewNote = typeof body.review_note === "string" ? body.review_note.trim().slice(0, 500) : "";
      if (!reference || !decision) return response({ error: "A payment reference and decision are required." }, 400);
      const { error } = await supabase.rpc("review_manual_wallet_payment", {
        p_reference: reference,
        p_admin_user_id: actorId,
        p_decision: decision,
        p_review_note: reviewNote || null,
      });
      if (error) return response({ error: "Could not review this manual payment. It may already be resolved." }, 409);
      const { data: payment } = await supabase.from("wallet_payments")
        .select("user_id,credits").eq("reference", reference).maybeSingle();
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        target_user_id: payment?.user_id ?? null,
        action: decision === "approve" ? "approve_manual_wallet_deposit" : "reject_manual_wallet_deposit",
        details: { reference, credits: payment?.credits ?? null, note: reviewNote || null },
      });
      return response({ success: true });
    }

    if (body.action === "update_settings") {
      const { allow_signups, maintenance_mode, max_domains_per_run, daily_free_credits, web_search_enabled } = body.settings ?? {};
      if (typeof allow_signups !== "boolean" || typeof maintenance_mode !== "boolean" ||
          !Number.isInteger(max_domains_per_run) || max_domains_per_run < 1 || max_domains_per_run > 5 ||
          !Number.isInteger(daily_free_credits) || daily_free_credits < 0 || daily_free_credits > 100000 ||
          typeof web_search_enabled !== "boolean") {
        return response({ error: "Invalid system settings." }, 400);
      }
      const { data: settings, error } = await supabase.from("system_settings")
        .update({ allow_signups, maintenance_mode, max_domains_per_run, daily_free_credits, web_search_enabled, updated_at: new Date().toISOString(), updated_by: actorId })
        .eq("id", 1)
        .select("allow_signups,maintenance_mode,max_domains_per_run,daily_free_credits,web_search_enabled,updated_at")
        .single();
      if (error || !settings) return response({ error: "Could not update system settings." }, 500);
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "update_system_settings",
        details: { allow_signups, maintenance_mode, max_domains_per_run, daily_free_credits, web_search_enabled },
      });
      return response({ settings });
    }

    if (body.action === "update_search_keys") {
      const keys = body.keys && typeof body.keys === "object" ? body.keys as Record<string, unknown> : {};
      const clear = body.clear && typeof body.clear === "object" ? body.clear as Record<string, unknown> : {};
      let changed = 0;
      for (const name of SEARCH_SECRET_NAMES) {
        const value = typeof keys[name] === "string" ? (keys[name] as string).trim() : "";
        if (clear[name] === true) {
          const { error } = await supabase.from("search_service_secrets").delete().eq("name", name);
          if (error) return response({ error: "Could not update search provider settings." }, 500);
          changed += 1;
        } else if (value) {
          const { error } = await supabase.from("search_service_secrets").upsert({
            name,
            secret_value: value,
            updated_by: actorId,
            updated_at: new Date().toISOString(),
          });
          if (error) return response({ error: "Could not update search provider settings." }, 500);
          changed += 1;
        }
      }
      if (!changed) return response({ error: "Enter a key or choose a saved key to remove." }, 400);
      const searchServices = await getSearchServiceStatus();
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "update_search_service_keys",
        details: { configured: searchServices },
      });
      return response({ search_services: searchServices });
    }

    if (body.action === "grant_credits") {
      const targetUserId = typeof body.user_id === "string" ? body.user_id : "";
      const amount = body.amount;
      if (!targetUserId || !Number.isInteger(amount) || amount < 1 || amount > 100000000) {
        return response({ error: "Provide a user and a valid credit amount." }, 400);
      }
      const { data: balance, error } = await supabase.rpc("grant_user_credits", {
        p_user_id: targetUserId,
        p_amount: amount,
        p_reason: "admin_credit_grant",
      });
      if (error) return response({ error: "Could not add credits to this account." }, 500);
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        target_user_id: targetUserId,
        action: "grant_credits",
        details: { amount },
      });
      return response({ balance });
    }

    if (body.action === "credit_management") {
      const now = new Date().toISOString();
      const [catalog, tiers, plans, subscriptions, transactions, settings] = await Promise.all([
        supabase.from("credit_catalog_settings").select("currency,min_payg_credits,max_payg_credits").eq("id", 1).maybeSingle(),
        supabase.from("credit_payg_tiers").select("credits,amount_minor").order("credits", { ascending: true }),
        supabase.from("credit_subscription_plans").select("id,slug,name,credits_limit,price_minor,currency,billing_interval,interval_count,enabled,sort_order,created_at,updated_at").order("sort_order").order("created_at", { ascending: true }),
        supabase.from("credit_subscriptions").select("id,user_id,plan_id,credits_limit,credits_remaining,starts_at,expires_at")
          .lte("starts_at", now).gt("expires_at", now).order("expires_at", { ascending: true }).limit(100),
        supabase.from("user_credit_transactions").select("id,user_id,transaction_type,amount,reason,reference_id,created_at")
          .order("created_at", { ascending: false }).limit(100),
        supabase.from("system_settings").select("daily_free_credits").eq("id", 1).single(),
      ]);
      const failedResult = [catalog, tiers, plans, subscriptions, transactions, settings].find((result) => result.error);
      if (failedResult?.error) {
        console.error("Could not load credit management data:", failedResult.error);
        return response({ error: "Could not load Credit Management." }, 500);
      }
      const { count: activeSubscriptionCount, error: countError } = await supabase.from("credit_subscriptions")
        .select("id", { count: "exact", head: true }).lte("starts_at", now).gt("expires_at", now);
      if (countError) {
        console.error("Could not count active credit subscriptions:", countError);
        return response({ error: "Could not count active subscriptions." }, 500);
      }
      return response({
        catalog: catalog.data ?? { currency: "NGN", min_payg_credits: 1000, max_payg_credits: 2000000 },
        tiers: tiers.data ?? [],
        plans: plans.data ?? [],
        daily_free_credits: settings.data.daily_free_credits,
        active_subscription_count: activeSubscriptionCount ?? 0,
        active_subscriptions: subscriptions.data ?? [],
        recent_transactions: transactions.data ?? [],
      });
    }

    if (body.action === "save_credit_catalog") {
      const currency = typeof body.currency === "string" ? body.currency.toUpperCase() : "";
      const minCredits = body.min_payg_credits;
      const maxCredits = body.max_payg_credits;
      const dailyFreeCredits = body.daily_free_credits;
      const tiers = Array.isArray(body.tiers) ? body.tiers : [];
      if (!/^[A-Z]{3}$/.test(currency) ||
          !Number.isInteger(minCredits) || minCredits < 1 ||
          !Number.isInteger(maxCredits) || maxCredits < minCredits || maxCredits > 2000000000 ||
          !Number.isInteger(dailyFreeCredits) || dailyFreeCredits < 0 || dailyFreeCredits > 100000 ||
          tiers.length < 2 || tiers.length > 100 ||
          !tiers.every((tier: unknown) => isRecord(tier) &&
            Number.isInteger(tier.credits) && Number(tier.credits) > 0 &&
            Number.isSafeInteger(tier.amount_minor) && Number(tier.amount_minor) >= 5000)) {
        return response({ error: "Enter valid currency, daily credits, PAYG limits, and at least two valid pricing tiers." }, 400);
      }
      const normalizedTiers = tiers.map((tier: { credits: number; amount_minor: number }) => ({
        credits: tier.credits,
        amount_minor: tier.amount_minor,
        updated_by: actorId,
        updated_at: new Date().toISOString(),
      })).sort((left: { credits: number }, right: { credits: number }) => left.credits - right.credits);
      if (normalizedTiers.some((tier: { credits: number }, index: number) =>
        index > 0 && tier.credits <= normalizedTiers[index - 1].credits) ||
          normalizedTiers[0].credits > minCredits ||
          normalizedTiers[normalizedTiers.length - 1].credits < maxCredits) {
        return response({ error: "Pricing tiers must be unique, sorted, and cover the configured PAYG credit range." }, 400);
      }
      const [catalogUpdate, settingsUpdate, tierUpsert, oldTiers] = await Promise.all([
        supabase.from("credit_catalog_settings").upsert({
          id: 1, currency, min_payg_credits: minCredits, max_payg_credits: maxCredits,
          updated_by: actorId, updated_at: new Date().toISOString(),
        }),
        supabase.from("system_settings").update({
          daily_free_credits: dailyFreeCredits, updated_by: actorId, updated_at: new Date().toISOString(),
        }).eq("id", 1),
        supabase.from("credit_payg_tiers").upsert(normalizedTiers, { onConflict: "credits" }),
        supabase.from("credit_payg_tiers").select("credits"),
      ]);
      if (catalogUpdate.error || settingsUpdate.error || tierUpsert.error || oldTiers.error) {
        console.error("Could not save credit catalog:", catalogUpdate.error ?? settingsUpdate.error ?? tierUpsert.error ?? oldTiers.error);
        return response({ error: "Could not save Credit Management settings." }, 500);
      }
      const activeTierIds = new Set(normalizedTiers.map((tier: { credits: number }) => tier.credits));
      const removedTiers = (oldTiers.data ?? []).map((tier) => tier.credits).filter((credits) => !activeTierIds.has(credits));
      if (removedTiers.length) {
        const { error } = await supabase.from("credit_payg_tiers").delete().in("credits", removedTiers);
        if (error) {
          console.error("Could not remove retired PAYG tiers:", error);
          return response({ error: "Settings were partly saved, but old pricing tiers could not be removed." }, 500);
        }
      }
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "update_credit_catalog",
        details: { currency, min_payg_credits: minCredits, max_payg_credits: maxCredits, tier_count: normalizedTiers.length, daily_free_credits: dailyFreeCredits },
      });
      return response({ success: true });
    }

    if (body.action === "save_credit_plan") {
      const plan = isRecord(body.plan) ? body.plan : {};
      const planId = typeof plan.id === "string" && USER_ID_PATTERN.test(plan.id) ? plan.id : undefined;
      const slug = typeof plan.slug === "string" ? plan.slug.trim().toLowerCase() : "";
      const name = typeof plan.name === "string" ? plan.name.trim() : "";
      const credits = plan.credits_limit;
      const priceMinor = plan.price_minor;
      const currency = typeof plan.currency === "string" ? plan.currency.toUpperCase() : "";
      const interval = typeof plan.billing_interval === "string" ? plan.billing_interval : "";
      const intervalCount = plan.interval_count;
      const enabled = plan.enabled;
      const sortOrder = plan.sort_order;
      if (slug.length < 2 || slug.length > 80 || !/^[a-z0-9][a-z0-9-]+$/.test(slug) ||
          name.length < 2 || name.length > 120 ||
          !Number.isSafeInteger(credits) || Number(credits) < 1 || Number(credits) > 2000000000 ||
          !Number.isSafeInteger(priceMinor) || Number(priceMinor) < 5000 || Number(priceMinor) > 1000000000 ||
          !/^[A-Z]{3}$/.test(currency) || !CREDIT_INTERVALS.includes(interval as typeof CREDIT_INTERVALS[number]) ||
          !Number.isInteger(intervalCount) || Number(intervalCount) < 1 || Number(intervalCount) > 36 ||
          typeof enabled !== "boolean" || !Number.isInteger(sortOrder) || Number(sortOrder) < 0 || Number(sortOrder) > 100000) {
        return response({ error: "Enter a valid plan name, slug, credit allowance, price, currency, interval, and status." }, 400);
      }
      const values = {
        ...(planId ? { id: planId } : {}),
        slug, name, credits_limit: credits, price_minor: priceMinor, currency,
        billing_interval: interval, interval_count: intervalCount, enabled, sort_order: sortOrder,
        updated_by: actorId, updated_at: new Date().toISOString(),
      };
      const { data: savedPlan, error } = await supabase.from("credit_subscription_plans")
        .upsert(values, { onConflict: planId ? "id" : "slug" })
        .select("id,slug,name,credits_limit,price_minor,currency,billing_interval,interval_count,enabled,sort_order,created_at,updated_at")
        .single();
      if (error || !savedPlan) {
        console.error("Could not save subscription plan:", error);
        return response({ error: "Could not save this subscription plan. Check whether its slug is already in use." }, 500);
      }
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "save_credit_subscription_plan",
        details: { plan_id: savedPlan.id, slug, enabled, credits_limit: credits },
      });
      return response({ plan: savedPlan });
    }

    if (body.action === "payment_gateway_settings") {
      const [{ data: settings, error }, { data: bank, error: bankError }] = await Promise.all([
        supabase.from("payment_gateway_settings").select("*"),
        supabase.from("wallet_funding_settings").select("bank_name,account_number,account_name").eq("id", 1).maybeSingle(),
      ]);
      if (error || bankError) {
        console.error("Could not load payment gateway settings:", error ?? bankError);
        return response({ error: "Could not load Payment Gateways." }, 500);
      }
      const configured = new Map((settings ?? []).map((item) => [item.gateway, item]));
      return response({
        gateways: PAYMENT_GATEWAYS.map((gateway) => {
          const item = configured.get(gateway);
          const envSecret = readGatewayEnvironment(gateway);
          const testMode = item?.test_mode ?? true;
          const testSecret = item?.test_secret_key ?? "";
          const liveSecret = item?.live_secret_key ?? "";
          const selectedSecret = testMode ? testSecret : liveSecret;
          const selectedPublic = testMode ? item?.test_public_key ?? "" : item?.live_public_key ?? "";
          const isConfigured = gateway === "manual"
            ? Boolean(bank?.bank_name && bank.account_number && bank.account_name)
            : gateway === "monnify"
              ? Boolean((selectedSecret && (selectedPublic || Deno.env.get("MONNIFY_API_KEY")) &&
                (item?.contract_code || Deno.env.get("MONNIFY_CONTRACT_CODE"))) || envSecret)
              : Boolean(selectedSecret || envSecret);
          return {
            gateway,
            enabled: item?.enabled ?? (gateway === "manual" ? isConfigured : Boolean(envSecret)),
            test_mode: testMode,
            currency: item?.currency ?? "NGN",
            test_public_key_masked: maskSecret(item?.test_public_key ?? ""),
            live_public_key_masked: maskSecret(item?.live_public_key ?? ""),
            test_secret_key_masked: maskSecret(testSecret),
            live_secret_key_masked: maskSecret(liveSecret),
            merchant_id_masked: maskSecret(item?.merchant_id ?? ""),
            contract_code_masked: maskSecret(item?.contract_code ?? ""),
            test_api_url: item?.test_api_url ?? "",
            live_api_url: item?.live_api_url ?? "",
            callback_url: item?.callback_url ?? "",
            webhook_url: item?.webhook_url ?? "",
            configured: isConfigured,
          };
        }),
      });
    }

    if (body.action === "save_payment_gateway") {
      const gateway = typeof body.gateway === "string" ? body.gateway : "";
      const enabled = body.enabled;
      const testMode = body.test_mode;
      const currency = typeof body.currency === "string" ? body.currency.toUpperCase() : "";
      if (!PAYMENT_GATEWAYS.includes(gateway as typeof PAYMENT_GATEWAYS[number]) ||
          typeof enabled !== "boolean" || typeof testMode !== "boolean" || !/^[A-Z]{3}$/.test(currency)) {
        return response({ error: "Enter valid payment gateway configuration." }, 400);
      }
      const urlFields = ["test_api_url", "live_api_url", "callback_url", "webhook_url"] as const;
      const values: Record<string, unknown> = {
        gateway, enabled, test_mode: testMode, currency, updated_by: actorId, updated_at: new Date().toISOString(),
      };
      const credentialFields = [
        "test_public_key", "live_public_key", "test_secret_key", "live_secret_key", "merchant_id", "contract_code",
      ] as const;
      for (const field of credentialFields) {
        const clear = body[`clear_${field}`] === true;
        const value = typeof body[field] === "string" ? body[field].trim() : "";
        if (clear) values[field] = "";
        else if (value) {
          if (value.length > 500) return response({ error: "A payment credential is too long." }, 400);
          values[field] = value;
        }
      }
      for (const field of urlFields) {
        const value = typeof body[field] === "string" ? body[field].trim() : "";
        if (value.length > 1000) return response({ error: "A gateway URL is too long." }, 400);
        if (value) {
          try {
            const parsed = new URL(value);
            if (parsed.protocol !== "https:") throw new Error("https required");
            if (field === "test_api_url" || field === "live_api_url") {
              const allowedHosts = PAYMENT_GATEWAY_API_HOSTS[gateway] ?? [];
              if (!allowedHosts.includes(parsed.hostname) || parsed.pathname !== "/" ||
                  parsed.username || parsed.password || parsed.search || parsed.hash) {
                throw new Error("untrusted gateway API base URL");
              }
            }
          } catch {
            return response({
              error: field === "test_api_url" || field === "live_api_url"
                ? `Use the official ${gateway} API host for ${field.replace(/_/g, " ")}.`
                : `Enter a valid HTTPS URL for ${field.replace(/_/g, " ")}.`,
            }, 400);
          }
        }
        values[field] = value;
      }
      const { error } = await supabase.from("payment_gateway_settings").upsert(values, { onConflict: "gateway" });
      if (error) {
        console.error("Could not save payment gateway settings:", error);
        return response({ error: "Could not save payment gateway settings." }, 500);
      }
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        action: "update_payment_gateway",
        details: { gateway, enabled, test_mode: testMode, currency },
      });
      return response({ success: true });
    }

    if (body.action === "general_data_counts") {
      const [
        scrapedDomains,
        parsedDomains,
        contacts,
        emailJobs,
        domainJobs,
        campaigns,
        templates,
      ] = await Promise.all([
        supabase.from("scrape_results").select("id", { count: "exact", head: true }),
        supabase.from("domain_parse_results").select("id", { count: "exact", head: true }),
        supabase.from("email_contacts").select("id", { count: "exact", head: true }),
        supabase.from("scraping_runs").select("id", { count: "exact", head: true }),
        supabase.from("domain_parsing_runs").select("id", { count: "exact", head: true }),
        supabase.from("campaign_queue").select("id", { count: "exact", head: true }),
        supabase.from("email_messages").select("id", { count: "exact", head: true }),
      ]);
      const failedCount = [scrapedDomains, parsedDomains, contacts, emailJobs, domainJobs, campaigns, templates]
        .find((result) => result.error);
      if (failedCount?.error) {
        console.error("Could not load general-data counts:", failedCount.error);
        return response({ error: "Could not load General Data counts." }, 500);
      }
      return response({
        counts: {
          scraped_domains: scrapedDomains.count ?? 0,
          parsed_domains: parsedDomains.count ?? 0,
          contacts: contacts.count ?? 0,
          email_jobs: emailJobs.count ?? 0,
          domain_jobs: domainJobs.count ?? 0,
          campaigns: campaigns.count ?? 0,
          templates: templates.count ?? 0,
        },
      });
    }

    if (body.action === "general_records") {
      const kind = typeof body.kind === "string" ? body.kind : "";
      if (!["email_jobs", "domain_jobs", "campaigns", "templates"].includes(kind)) {
        return response({ error: "Choose a valid General Data group." }, 400);
      }
      const search = typeof body.query === "string" ? body.query.trim().slice(0, 100).replace(/[%_,()]/g, "") : "";
      const page = Math.max(0, Math.min(10000, Number.isInteger(body.page) ? body.page : 0));
      let records: unknown[] | null = null;
      let count: number | null = null;
      let queryError: { message: string } | null = null;
      if (kind === "email_jobs") {
        let query = supabase.from("scraping_runs")
          .select("id,user_id,domain,status,total_emails,created_at,updated_at", { count: "exact" });
        if (search) query = query.ilike("domain", `%${search}%`);
        const result = await query.order("created_at", { ascending: false }).range(page * 50, page * 50 + 49);
        records = result.data;
        count = result.count;
        queryError = result.error;
      } else if (kind === "domain_jobs") {
        let query = supabase.from("domain_parsing_runs")
          .select("id,user_id,source_url,source_type,status,total_domains,created_at", { count: "exact" });
        if (search) query = query.ilike("source_url", `%${search}%`);
        const result = await query.order("created_at", { ascending: false }).range(page * 50, page * 50 + 49);
        records = result.data;
        count = result.count;
        queryError = result.error;
      } else if (kind === "campaigns") {
        let query = supabase.from("campaign_queue")
          .select("id,user_id,message_id,smtp_config_id,status,total_sent,total_failed,created_at", { count: "exact" });
        if (search) query = query.ilike("status", `%${search}%`);
        const result = await query.order("created_at", { ascending: false }).range(page * 50, page * 50 + 49);
        records = result.data;
        count = result.count;
        queryError = result.error;
      } else {
        let query = supabase.from("email_messages")
          .select("id,user_id,subject,recipient_type,created_at,updated_at", { count: "exact" });
        if (search) query = query.ilike("subject", `%${search}%`);
        const result = await query.order("updated_at", { ascending: false }).range(page * 50, page * 50 + 49);
        records = result.data;
        count = result.count;
        queryError = result.error;
      }
      if (queryError) {
        console.error(`Could not load General Data ${kind}:`, queryError);
        return response({ error: `Could not load ${kind.replace(/_/g, " ")}.` }, 500);
      }
      if (kind === "campaigns" && records?.length) {
        const campaignIds = (records as Array<{ id: string }>).map((record) => record.id);
        const deliveredCounts = await Promise.all(campaignIds.map(async (campaignId) => {
          const result = await supabase.from("email_message_threads")
            .select("id", { count: "exact", head: true })
            .eq("campaign_queue_id", campaignId).eq("status", "delivered");
          if (result.error) {
            console.error("Could not count delivered campaign messages:", result.error);
            throw new Error("Could not load campaign delivery counts.");
          }
          return [campaignId, result.count ?? 0] as const;
        }));
        const deliveredByCampaign = new Map(deliveredCounts);
        records = (records as Array<Record<string, unknown>>).map((record) => ({
          ...record,
          delivered_count: deliveredByCampaign.get(String(record.id)) ?? 0,
        }));
      }
      return response({ records: records ?? [], total: count ?? 0 });
    }

    if (body.action === "contacts") {
      const search = typeof body.query === "string" ? body.query.trim().slice(0, 100) : "";
      const page = Math.max(0, Math.min(10000, Number.isInteger(body.page) ? body.page : 0));
      let query = supabase.from("email_contacts")
        .select("id,user_id,email,domain,source_run_id,verification_status,last_seen_at,last_sent_at,suppressed_at", { count: "exact" });
      if (search) query = query.ilike("email", `%${search.replace(/[%_,()]/g, "")}%`);
      const { data: contacts, count, error } = await query
        .order("last_seen_at", { ascending: false })
        .range(page * 50, page * 50 + 49);
      if (error) return response({ error: "Could not load contacts." }, 500);
      return response({ contacts, total: count ?? 0 });
    }

    if (body.action === "user_contacts") {
      const targetUserId = typeof body.user_id === "string" ? body.user_id : "";
      if (!USER_ID_PATTERN.test(targetUserId)) return response({ error: "A valid user id is required." }, 400);
      const search = typeof body.query === "string" ? body.query.trim().slice(0, 100) : "";
      const page = Math.max(0, Math.min(10000, Number.isInteger(body.page) ? body.page : 0));
      let query = supabase.from("email_contacts")
        .select("id,user_id,email,domain,source_run_id,verification_status,last_seen_at,last_sent_at,suppressed_at", { count: "exact" })
        .eq("user_id", targetUserId);
      if (search) query = query.ilike("email", `%${search.replace(/[%_,()]/g, "")}%`);
      const { data: contacts, count, error } = await query
        .order("last_seen_at", { ascending: false })
        .range(page * 50, page * 50 + 49);
      if (error) {
        console.error("Could not load user-scoped contacts:", error);
        return response({ error: "Could not load this user's contacts." }, 500);
      }
      return response({ contacts, total: count ?? 0 });
    }

    if (body.action === "user_profile_summary") {
      const targetUserId = typeof body.user_id === "string" ? body.user_id : "";
      if (!USER_ID_PATTERN.test(targetUserId)) return response({ error: "A valid user id is required." }, 400);
      const now = new Date().toISOString();
      const [
        scrapeJobs,
        domainScrapes,
        domainResults,
        domainSearches,
        contacts,
        sentMessages,
        deliveredMessages,
        failedMessages,
        subscriptions,
        creditAccount,
      ] = await Promise.all([
        supabase.from("scraping_runs").select("id", { count: "exact", head: true }).eq("user_id", targetUserId),
        supabase.from("domain_parsing_runs").select("id", { count: "exact", head: true }).eq("user_id", targetUserId),
        supabase.from("domain_parse_results").select("id", { count: "exact", head: true }).eq("user_id", targetUserId),
        supabase.from("discovery_searches").select("id", { count: "exact", head: true })
          .eq("user_id", targetUserId).eq("provider", "places"),
        supabase.from("email_contacts").select("id", { count: "exact", head: true }).eq("user_id", targetUserId),
        supabase.from("email_message_threads").select("id", { count: "exact", head: true })
          .eq("user_id", targetUserId).in("status", ["sent", "delivered", "replied"]),
        supabase.from("email_message_threads").select("id", { count: "exact", head: true })
          .eq("user_id", targetUserId).eq("status", "delivered"),
        supabase.from("email_message_threads").select("id", { count: "exact", head: true })
          .eq("user_id", targetUserId).in("status", ["failed", "bounced", "complained"]),
        supabase.from("credit_subscriptions").select("credits_remaining")
          .eq("user_id", targetUserId).lte("starts_at", now).gt("expires_at", now).gt("credits_remaining", 0),
        supabase.from("user_credit_accounts").select("daily_remaining,purchased_credits,daily_reset_date")
          .eq("user_id", targetUserId).maybeSingle(),
      ]);
      const summaryResults = [
        scrapeJobs, domainScrapes, domainResults, domainSearches, contacts, sentMessages,
        deliveredMessages, failedMessages, subscriptions, creditAccount,
      ];
      const failedSummary = summaryResults.find((result) => result.error);
      if (failedSummary?.error) {
        console.error("Could not load admin user profile summary:", failedSummary.error);
        return response({ error: "Could not load this user's profile summary." }, 500);
      }
      return response({
        summary: {
          scrape_jobs: scrapeJobs.count ?? 0,
          domain_scrapes: domainScrapes.count ?? 0,
          domain_results: domainResults.count ?? 0,
          domain_searches: domainSearches.count ?? 0,
          contacts: contacts.count ?? 0,
          messages_sent: sentMessages.count ?? 0,
          delivered_messages: deliveredMessages.count ?? 0,
          failed_messages: failedMessages.count ?? 0,
          active_subscriptions: subscriptions.data?.length ?? 0,
          plan_credits: (subscriptions.data ?? []).reduce((total, item) => total + Number(item.credits_remaining), 0),
          daily_credits: Number(creditAccount.data?.daily_remaining ?? 0),
          wallet_credits: Number(creditAccount.data?.purchased_credits ?? 0),
          daily_reset_date: creditAccount.data?.daily_reset_date ?? null,
        },
      });
    }

    if (body.action === "domain_records") {
      const source = body.source === "parsed" ? "parsed" : "scraped";
      const search = typeof body.query === "string" ? body.query.trim().slice(0, 100) : "";
      const page = Math.max(0, Math.min(10000, Number.isInteger(body.page) ? body.page : 0));
      if (source === "parsed") {
        let query = supabase.from("domain_parse_results")
          .select("id,user_id,run_id,domain,name,category,source_page_url,created_at", { count: "exact" });
        if (search) query = query.ilike("domain", `%${search.replace(/[%_,()]/g, "")}%`);
        const { data: records, count, error } = await query.order("created_at", { ascending: false })
          .range(page * 50, page * 50 + 49);
        if (error) {
          console.error("Could not load parsed domain records:", error);
          return response({ error: "Could not load domain records." }, 500);
        }
        return response({ records, total: count ?? 0 });
      }

      let query = supabase.from("scrape_results")
        .select("id,user_id,run_id,domain,status,created_at", { count: "exact" });
      if (search) query = query.ilike("domain", `%${search.replace(/[%_,()]/g, "")}%`);
      const { data: records, count, error } = await query.order("created_at", { ascending: false })
        .range(page * 50, page * 50 + 49);
      if (error) {
        console.error("Could not load scraped domain records:", error);
        return response({ error: "Could not load domain records." }, 500);
      }
      return response({ records, total: count ?? 0 });
    }

    if (body.action === "user_history") {
      const targetUserId = typeof body.user_id === "string" ? body.user_id : "";
      if (!USER_ID_PATTERN.test(targetUserId)) {
        return response({ error: "A valid user id is required." }, 400);
      }
      const [
        emailRuns,
        emailResults,
        domainRuns,
        domainResults,
        mapSearches,
        verifierRuns,
        verifierResults,
        savedMessages,
        campaigns,
        messageThreads,
        messageReplies,
        smtpAccounts,
        smtpAttempts,
        subscriptions,
        walletPayments,
        creditTransactions,
        creditAccount,
      ] = await Promise.all([
        supabase.from("scraping_runs").select("id,domain,status,total_emails,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(50),
        supabase.from("scrape_results").select("id,run_id,domain,emails,status,pages_scanned,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("domain_parsing_runs").select("id,source_url,source_type,status,total_domains,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(50),
        supabase.from("domain_parse_results").select("id,run_id,domain,name,category,source_page_url,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("discovery_searches").select("id,provider,query,result_count,created_at")
          .eq("user_id", targetUserId).eq("provider", "places").order("created_at", { ascending: false }).limit(50),
        supabase.from("email_verification_runs").select("id,source,total_processed,mail_enabled_count,invalid_count,duplicate_count,check_failed_count,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(50),
        supabase.from("email_verification_results").select("id,run_id,email,status,reason")
          .eq("user_id", targetUserId).order("position").limit(100),
        supabase.from("email_messages").select("id,subject,recipient_type,created_at,updated_at")
          .eq("user_id", targetUserId).order("updated_at", { ascending: false }).limit(1000),
        supabase.from("campaign_queue").select("id,message_id,smtp_config_id,status,total_sent,total_failed,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(1000),
        supabase.from("email_message_threads").select("id,campaign_queue_id,recipient_email,subject,status,last_activity_at")
          .eq("user_id", targetUserId).order("last_activity_at", { ascending: false }).limit(100),
        supabase.from("email_message_replies").select("id,thread_id,direction,status,sender_email,recipient_email,subject,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("smtp_configs").select("id,host,port,from_email,from_name,is_active,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("smtp_dispatch_attempts").select("smtp_config_id,outcome,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(200),
        supabase.from("credit_subscriptions").select("bundle_type,credits_limit,starts_at,expires_at,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("wallet_payments").select("reference,bundle_type,amount_minor,currency,credits,status,created_at,paid_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("user_credit_transactions").select("id,transaction_type,amount,reason,reference_id,created_at")
          .eq("user_id", targetUserId).order("created_at", { ascending: false }).limit(100),
        supabase.from("user_credit_accounts").select("daily_remaining,purchased_credits,daily_reset_date")
          .eq("user_id", targetUserId).maybeSingle(),
      ]);
      const historyResults = [
        emailRuns, emailResults, domainRuns, domainResults, mapSearches, verifierRuns, verifierResults,
        savedMessages, campaigns, messageThreads, messageReplies, smtpAccounts, smtpAttempts, subscriptions, walletPayments,
        creditTransactions, creditAccount,
      ];
      const failedHistory = historyResults.find((result) => result.error);
      if (failedHistory?.error) {
        console.error("Could not load admin user history:", failedHistory.error);
        return response({ error: "Could not load this user's account history." }, 500);
      }
      return response({
        history: {
          email_runs: emailRuns.data ?? [],
          email_results: emailResults.data ?? [],
          domain_runs: domainRuns.data ?? [],
          domain_results: domainResults.data ?? [],
          map_searches: mapSearches.data ?? [],
          verifier_runs: verifierRuns.data ?? [],
          verifier_results: verifierResults.data ?? [],
          saved_messages: savedMessages.data ?? [],
          campaigns: campaigns.data ?? [],
          message_threads: messageThreads.data ?? [],
          message_replies: messageReplies.data ?? [],
          smtp_accounts: smtpAccounts.data ?? [],
          smtp_attempts: smtpAttempts.data ?? [],
          subscriptions: subscriptions.data ?? [],
          wallet_payments: walletPayments.data ?? [],
          credit_transactions: creditTransactions.data ?? [],
          credit_account: creditAccount.data,
        },
      });
    }

    if (body.action === "suppress_contact") {
      const contactId = typeof body.contact_id === "string" ? body.contact_id : "";
      if (!contactId) return response({ error: "A contact id is required." }, 400);
      const suppressed = body.suppressed !== false;
      const { data: contact, error } = await supabase.from("email_contacts")
        .update({ suppressed_at: suppressed ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
        .eq("id", contactId)
        .select("id,user_id,email")
        .maybeSingle();
      if (error || !contact) return response({ error: "Could not update contact status." }, 404);
      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        target_user_id: contact.user_id,
        action: suppressed ? "suppress_contact" : "unsuppress_contact",
        details: { contact_id: contact.id, email: contact.email },
      });
      return response({ success: true });
    }

    if (body.action === "set_role") {
      const targetUserId = typeof body.user_id === "string" ? body.user_id : "";
      const role = body.role === "admin" ? "admin" : body.role === "user" ? "user" : null;
      if (!targetUserId || !role) return response({ error: "A user id and valid role are required." }, 400);
      if (targetUserId === actorId && role !== "admin") return response({ error: "You cannot remove your own administrator role." }, 400);

      if (role === "admin") {
        const { error } = await supabase.from("user_roles").upsert({ user_id: targetUserId, role }, { onConflict: "user_id,role" });
        if (error) return response({ error: "Could not assign administrator role." }, 500);
      } else {
        const { count } = await supabase.from("user_roles").select("user_id", { count: "exact", head: true }).eq("role", "admin");
        const { data: targetRole } = await supabase.from("user_roles").select("user_id").eq("user_id", targetUserId).eq("role", "admin").maybeSingle();
        if (targetRole && (count ?? 0) <= 1) return response({ error: "The last administrator cannot be removed." }, 400);
        const { error } = await supabase.from("user_roles").delete().eq("user_id", targetUserId).eq("role", "admin");
        if (error) return response({ error: "Could not remove administrator role." }, 500);
      }

      await supabase.from("admin_audit_log").insert({
        actor_id: actorId,
        target_user_id: targetUserId,
        action: role === "admin" ? "grant_admin" : "revoke_admin",
        details: { role },
      });
      return response({ success: true });
    }

    const tables = [
      "scraping_runs", "scrape_results", "domain_parsing_runs", "domain_parse_results",
      "email_contacts", "email_lists", "email_list_contacts", "email_delivery_log",
      "email_messages", "campaign_queue", "discovery_searches", "user_roles", "admin_audit_log",
      "user_credit_accounts", "user_credit_transactions", "wallet_payments", "credit_subscriptions",
      "email_verification_runs", "email_verification_results", "email_message_threads",
      "email_message_replies", "smtp_configs", "smtp_dispatch_attempts",
    ] as const;
    const counts = await Promise.all(tables.map(async (table) => {
      const { count, error } = await supabase.from(table).select("*", { count: "exact", head: true });
      if (error) throw error;
      return [table, count ?? 0] as const;
    }));
    const userRows: Array<{ id: string; email?: string; created_at: string; last_sign_in_at?: string }> = [];
    for (let page = 1; ; page += 1) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      userRows.push(...data.users);
      if (data.users.length < 1000) break;
    }
    const now = new Date().toISOString();
    const [runsResult, auditResult, settingsResult, walletFundingResult, activeSubscriptions, activeSmtp, placesSearches, verifiedEmails, sentMessages, validDomains] = await Promise.all([
      supabase.from("scraping_runs").select("id,user_id,domain,status,total_emails,created_at").order("created_at", { ascending: false }).limit(20),
      supabase.from("admin_audit_log").select("id,actor_id,target_user_id,action,details,created_at").order("created_at", { ascending: false }).limit(20),
      supabase.from("system_settings").select("allow_signups,maintenance_mode,max_domains_per_run,daily_free_credits,web_search_enabled,updated_at").eq("id", 1).single(),
      supabase.from("wallet_funding_settings").select("bank_name,account_number,account_name,updated_at").eq("id", 1).maybeSingle(),
      supabase.from("credit_subscriptions").select("id", { count: "exact", head: true }).lte("starts_at", now).gt("expires_at", now),
      supabase.from("smtp_configs").select("id", { count: "exact", head: true }).eq("is_active", true),
      supabase.from("discovery_searches").select("id", { count: "exact", head: true }).eq("provider", "places"),
      supabase.from("email_verification_results").select("id", { count: "exact", head: true }).eq("status", "mail_enabled"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "sent"),
      supabase.from("scrape_results").select("id", { count: "exact", head: true }).eq("status", "completed"),
    ]);
    if (runsResult.error || auditResult.error || settingsResult.error || walletFundingResult.error ||
        activeSubscriptions.error || activeSmtp.error || placesSearches.error || verifiedEmails.error || sentMessages.error || validDomains.error) {
      throw new Error("Could not load admin overview.");
    }
    const userIds = userRows.map((user) => user.id);
    const [rolesResult, creditAccountsResult, subscriptionsResult] = userIds.length
      ? await Promise.all([
          supabase.from("user_roles").select("user_id,role").in("user_id", userIds),
          supabase.from("user_credit_accounts").select("user_id,daily_remaining,purchased_credits,daily_reset_date").in("user_id", userIds),
          supabase.from("credit_subscriptions").select("user_id,credits_remaining,expires_at")
            .in("user_id", userIds).lte("starts_at", now).gt("expires_at", now),
        ])
      : [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }];
    if (rolesResult.error || creditAccountsResult.error || subscriptionsResult.error) throw new Error("Could not load user balances.");

    const searchServices = await getSearchServiceStatus();
    const overviewCounts = Object.fromEntries(counts);
    overviewCounts.users = userRows.length;
    overviewCounts.active_subscriptions = activeSubscriptions.count ?? 0;
    overviewCounts.active_smtp_accounts = activeSmtp.count ?? 0;
    overviewCounts.maps_searches = placesSearches.count ?? 0;
    overviewCounts.verified_emails = verifiedEmails.count ?? 0;
    overviewCounts.messages_sent = sentMessages.count ?? 0;
    overviewCounts.valid_domains = validDomains.count ?? 0;
    return response({
      counts: overviewCounts,
      users: userRows.map((user) => ({
        id: user.id,
        email: user.email,
        created_at: user.created_at,
        last_sign_in_at: user.last_sign_in_at,
        roles: (rolesResult.data ?? []).filter((role) => role.user_id === user.id).map((role) => role.role),
        credit_balance: (() => {
          const account = (creditAccountsResult.data ?? []).find((item) => item.user_id === user.id);
          if (!account) return null;
          const subscriptions = (subscriptionsResult.data ?? []).filter((item) => item.user_id === user.id);
          return {
            ...account,
            subscription_remaining: subscriptions.reduce((total, item) => total + Number(item.credits_remaining), 0),
            subscription_expires_at: subscriptions[0]?.expires_at ?? null,
          };
        })(),
      })),
      recent_runs: runsResult.data,
      audit_log: auditResult.data,
      system_settings: settingsResult.data,
      wallet_funding_settings: walletFundingResult.data,
      search_services: searchServices,
    });
  } catch (error) {
    console.error("Admin console request failed:", error);
    return response({ error: "Admin request failed. Check the function logs." }, 500);
  }
});