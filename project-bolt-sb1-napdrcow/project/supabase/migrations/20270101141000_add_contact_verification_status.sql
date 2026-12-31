ALTER TABLE public.email_contacts
  ADD COLUMN IF NOT EXISTS verification_status text
    CHECK (verification_status IN ('mail_enabled', 'invalid', 'duplicate', 'check_failed')),
  ADD COLUMN IF NOT EXISTS verification_checked_at timestamptz;

WITH latest_verification AS (
  SELECT DISTINCT ON (result.user_id, lower(result.email))
    result.user_id,
    lower(result.email) AS email,
    result.status,
    run.created_at AS checked_at
  FROM public.email_verification_results AS result
  JOIN public.email_verification_runs AS run
    ON run.id = result.run_id AND run.user_id = result.user_id
  ORDER BY result.user_id, lower(result.email), run.created_at DESC, result.position DESC
)
UPDATE public.email_contacts AS contact
SET verification_status = latest.status,
    verification_checked_at = latest.checked_at
FROM latest_verification AS latest
WHERE contact.user_id = latest.user_id
  AND contact.email = latest.email;

CREATE OR REPLACE FUNCTION public.sync_email_contact_verification_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  verification_user_id uuid;
  verification_email text;
  latest_status text;
  latest_checked_at timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    verification_user_id := OLD.user_id;
    verification_email := lower(OLD.email);
  ELSE
    verification_user_id := NEW.user_id;
    verification_email := lower(NEW.email);
  END IF;

  SELECT result.status, run.created_at
  INTO latest_status, latest_checked_at
  FROM public.email_verification_results AS result
  JOIN public.email_verification_runs AS run
    ON run.id = result.run_id AND run.user_id = result.user_id
  WHERE result.user_id = verification_user_id
    AND lower(result.email) = verification_email
  ORDER BY run.created_at DESC, result.position DESC
  LIMIT 1;

  UPDATE public.email_contacts AS contact
  SET verification_status = latest_status,
      verification_checked_at = latest_checked_at,
      updated_at = now()
  WHERE contact.user_id = verification_user_id
    AND contact.email = verification_email;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS email_verification_results_sync_contact ON public.email_verification_results;
CREATE TRIGGER email_verification_results_sync_contact
AFTER INSERT OR UPDATE OR DELETE ON public.email_verification_results
FOR EACH ROW
EXECUTE FUNCTION public.sync_email_contact_verification_status();

CREATE OR REPLACE FUNCTION public.populate_email_contact_verification_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  SELECT result.status, run.created_at
  INTO NEW.verification_status, NEW.verification_checked_at
  FROM public.email_verification_results AS result
  JOIN public.email_verification_runs AS run
    ON run.id = result.run_id AND run.user_id = result.user_id
  WHERE result.user_id = NEW.user_id
    AND lower(result.email) = NEW.email
  ORDER BY run.created_at DESC, result.position DESC
  LIMIT 1;

  RETURN NEW;
END;
$$;

CREATE TRIGGER email_contacts_populate_verification_status
BEFORE INSERT ON public.email_contacts
FOR EACH ROW
EXECUTE FUNCTION public.populate_email_contact_verification_status();
