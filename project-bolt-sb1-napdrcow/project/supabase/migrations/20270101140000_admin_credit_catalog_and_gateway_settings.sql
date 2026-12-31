CREATE TABLE IF NOT EXISTS public.credit_catalog_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  min_payg_credits integer NOT NULL DEFAULT 1000 CHECK (min_payg_credits > 0),
  max_payg_credits integer NOT NULL DEFAULT 2000000 CHECK (max_payg_credits >= min_payg_credits),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.credit_payg_tiers (
  credits integer PRIMARY KEY CHECK (credits > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.credit_subscription_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,79}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  credits_limit bigint NOT NULL CHECK (credits_limit BETWEEN 1 AND 2000000000),
  price_minor bigint NOT NULL CHECK (price_minor BETWEEN 5000 AND 1000000000),
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  billing_interval text NOT NULL CHECK (billing_interval IN ('day', 'week', 'month', 'year')),
  interval_count smallint NOT NULL DEFAULT 1 CHECK (interval_count BETWEEN 1 AND 36),
  enabled boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.payment_gateway_settings (
  gateway text PRIMARY KEY CHECK (gateway IN ('paystack', 'flutterwave', 'monnify', 'korapay', 'manual')),
  enabled boolean NOT NULL DEFAULT false,
  test_mode boolean NOT NULL DEFAULT true,
  test_public_key text NOT NULL DEFAULT '',
  live_public_key text NOT NULL DEFAULT '',
  test_secret_key text NOT NULL DEFAULT '',
  live_secret_key text NOT NULL DEFAULT '',
  merchant_id text NOT NULL DEFAULT '',
  contract_code text NOT NULL DEFAULT '',
  test_api_url text NOT NULL DEFAULT '',
  live_api_url text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  callback_url text NOT NULL DEFAULT '',
  webhook_url text NOT NULL DEFAULT '',
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.wallet_payments
  ADD COLUMN IF NOT EXISTS plan_id uuid REFERENCES public.credit_subscription_plans(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subscription_interval text NOT NULL DEFAULT 'day'
    CHECK (subscription_interval IN ('day', 'week', 'month', 'year')),
  ADD COLUMN IF NOT EXISTS subscription_interval_count smallint NOT NULL DEFAULT 30
    CHECK (subscription_interval_count BETWEEN 1 AND 36),
  ADD COLUMN IF NOT EXISTS gateway_test_mode boolean,
  ADD COLUMN IF NOT EXISTS gateway_api_url text;

ALTER TABLE public.credit_subscriptions
  ADD COLUMN IF NOT EXISTS plan_id uuid REFERENCES public.credit_subscription_plans(id) ON DELETE SET NULL;

INSERT INTO public.credit_catalog_settings (id) VALUES (1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.credit_payg_tiers (credits, amount_minor) VALUES
  (1000, 100000),
  (5000, 400000),
  (10000, 700000),
  (25000, 1500000),
  (50000, 2800000),
  (100000, 5200000),
  (250000, 12500000)
ON CONFLICT (credits) DO NOTHING;

INSERT INTO public.credit_subscription_plans (
  id, slug, name, credits_limit, price_minor, currency, billing_interval, interval_count, enabled, sort_order
) VALUES (
  'd6d3ac75-e77a-4f4a-9c60-67d56f047a01',
  'monthly-unlimited',
  'Monthly unlimited',
  1000000,
  2500000,
  'NGN',
  'month',
  1,
  true,
  0
)
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE public.credit_catalog_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_payg_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_gateway_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.credit_catalog_settings, public.credit_payg_tiers,
  public.credit_subscription_plans, public.payment_gateway_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.credit_catalog_settings, public.credit_payg_tiers,
  public.credit_subscription_plans, public.payment_gateway_settings TO service_role;

CREATE OR REPLACE FUNCTION public.confirm_wallet_payment(
  p_reference text,
  p_gateway_transaction_id text,
  p_amount_minor bigint,
  p_currency text
)
RETURNS TABLE(applied boolean, daily_remaining integer, purchased_credits bigint, total_remaining bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.wallet_payments%ROWTYPE;
  v_account public.user_credit_accounts%ROWTYPE;
  v_subscription_remaining bigint;
  v_subscription_starts_at timestamptz;
  v_subscription_expires_at timestamptz;
  v_interval interval;
BEGIN
  SELECT * INTO v_payment
  FROM public.wallet_payments
  WHERE reference = p_reference
    AND gateway IN ('paystack', 'flutterwave', 'monnify', 'korapay')
  FOR UPDATE;

  IF NOT FOUND THEN RAISE EXCEPTION 'Automated wallet payment reference not found'; END IF;
  IF v_payment.amount_minor <> p_amount_minor OR v_payment.currency <> upper(p_currency) THEN
    RAISE EXCEPTION 'Verified payment amount or currency does not match';
  END IF;

  IF v_payment.status = 'paid' THEN
    v_account := public.refresh_user_credit_account(v_payment.user_id);
    SELECT COALESCE(sum(credits_remaining), 0)
    INTO v_subscription_remaining
    FROM public.credit_subscriptions
    WHERE user_id = v_payment.user_id AND starts_at <= now() AND expires_at > now();
    RETURN QUERY SELECT false, v_account.daily_remaining, v_account.purchased_credits,
      v_account.daily_remaining::bigint + v_account.purchased_credits + v_subscription_remaining;
    RETURN;
  END IF;

  IF v_payment.status <> 'pending' THEN RAISE EXCEPTION 'Wallet payment is not pending'; END IF;
  v_account := public.refresh_user_credit_account(v_payment.user_id);
  SELECT * INTO v_account
  FROM public.user_credit_accounts
  WHERE user_id = v_payment.user_id
  FOR UPDATE;

  IF v_payment.bundle_type = 'monthly' THEN
    IF v_payment.credits < 1 THEN RAISE EXCEPTION 'Invalid subscription credit limit'; END IF;
    IF v_payment.plan_id IS NULL AND (v_payment.credits <> 1000000 OR v_payment.subscription_interval <> 'day' OR v_payment.subscription_interval_count <> 30) THEN
      RAISE EXCEPTION 'Invalid legacy monthly subscription';
    END IF;
    SELECT greatest(now(), COALESCE(max(expires_at), now()))
    INTO v_subscription_starts_at
    FROM public.credit_subscriptions
    WHERE user_id = v_payment.user_id;

    v_interval := CASE v_payment.subscription_interval
      WHEN 'day' THEN make_interval(days => v_payment.subscription_interval_count)
      WHEN 'week' THEN make_interval(days => 7 * v_payment.subscription_interval_count)
      WHEN 'month' THEN make_interval(months => v_payment.subscription_interval_count)
      WHEN 'year' THEN make_interval(months => 12 * v_payment.subscription_interval_count)
    END;
    v_subscription_expires_at := v_subscription_starts_at + v_interval;

    INSERT INTO public.credit_subscriptions (
      user_id, bundle_type, credits_limit, credits_remaining, starts_at, expires_at, plan_id
    ) VALUES (
      v_payment.user_id, 'monthly', v_payment.credits, v_payment.credits,
      v_subscription_starts_at, v_subscription_expires_at, v_payment.plan_id
    );
  ELSE
    UPDATE public.user_credit_accounts AS account
    SET purchased_credits = account.purchased_credits + v_payment.credits,
        updated_at = now()
    WHERE account.user_id = v_payment.user_id
    RETURNING account.* INTO v_account;
  END IF;

  UPDATE public.wallet_payments
  SET status = 'paid',
      gateway_transaction_id = p_gateway_transaction_id,
      subscription_expires_at = v_subscription_expires_at,
      paid_at = now()
  WHERE reference = p_reference;

  INSERT INTO public.user_credit_transactions (
    user_id, transaction_type, amount, reason, reference_id, daily_balance_after, purchased_balance_after
  ) VALUES (
    v_payment.user_id,
    CASE WHEN v_payment.bundle_type = 'monthly' THEN 'subscription_grant' ELSE 'top_up' END,
    v_payment.credits,
    COALESCE(v_payment.bundle_type, 'bundle') || '_payment',
    p_reference,
    v_account.daily_remaining,
    v_account.purchased_credits
  );

  SELECT COALESCE(sum(credits_remaining), 0)
  INTO v_subscription_remaining
  FROM public.credit_subscriptions
  WHERE user_id = v_payment.user_id AND starts_at <= now() AND expires_at > now();

  RETURN QUERY SELECT true, v_account.daily_remaining, v_account.purchased_credits,
    v_account.daily_remaining::bigint + v_account.purchased_credits + v_subscription_remaining;
END;
$$;
