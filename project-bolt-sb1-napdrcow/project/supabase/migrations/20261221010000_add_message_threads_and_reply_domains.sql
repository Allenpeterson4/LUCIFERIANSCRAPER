ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS reply_tracking_domain text;

CREATE TABLE IF NOT EXISTS public.email_message_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  campaign_queue_id uuid REFERENCES public.campaign_queue(id) ON DELETE SET NULL,
  message_id uuid REFERENCES public.email_messages(id) ON DELETE SET NULL,
  smtp_config_id uuid REFERENCES public.smtp_configs(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES public.email_contacts(id) ON DELETE SET NULL,
  recipient_email text NOT NULL,
  sender_email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  format text NOT NULL DEFAULT 'text' CHECK (format IN ('text', 'html')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'bounced', 'complained', 'replied')),
  reply_to_address text NOT NULL UNIQUE,
  provider_message_id text UNIQUE,
  sent_at timestamptz,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.email_reply_tracking
  ADD COLUMN IF NOT EXISTS thread_id uuid REFERENCES public.email_message_threads(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.email_message_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.email_message_threads(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'sending', 'sent', 'failed')),
  sender_email text NOT NULL,
  recipient_email text NOT NULL,
  subject text,
  body_text text NOT NULL DEFAULT '',
  body_html text,
  provider_message_id text,
  notification_sent_at timestamptz,
  notification_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.email_message_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.email_message_threads(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider_event_id text,
  event_type text NOT NULL,
  detail text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_message_replies_provider_message
  ON public.email_message_replies (provider_message_id)
  WHERE provider_message_id IS NOT NULL AND direction = 'inbound';
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_message_threads_campaign_recipient_unique
  ON public.email_message_threads (campaign_queue_id, recipient_email)
  WHERE campaign_queue_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_message_events_provider_id
  ON public.email_message_events (provider_event_id);
CREATE INDEX IF NOT EXISTS idx_email_message_threads_user_activity
  ON public.email_message_threads (user_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_message_threads_campaign_recipient
  ON public.email_message_threads (campaign_queue_id, recipient_email);
CREATE INDEX IF NOT EXISTS idx_email_message_replies_thread_created
  ON public.email_message_replies (thread_id, created_at);

ALTER TABLE public.email_message_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.email_message_threads, public.email_message_replies, public.email_message_events FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.email_message_threads, public.email_message_replies, public.email_message_events TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.email_message_threads, public.email_message_replies, public.email_message_events TO service_role;

CREATE POLICY "owners_read_email_message_threads" ON public.email_message_threads
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "owners_read_email_message_replies" ON public.email_message_replies
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "owners_read_email_message_events" ON public.email_message_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());

INSERT INTO public.email_message_threads (
  user_id, campaign_queue_id, message_id, smtp_config_id, contact_id,
  recipient_email, sender_email, subject, body, format, status,
  reply_to_address, sent_at, last_activity_at, created_at, updated_at
)
SELECT
  tracking.user_id,
  tracking.campaign_queue_id,
  tracking.message_id,
  campaign.smtp_config_id,
  tracking.contact_id,
  tracking.recipient_email,
  smtp.from_email,
  message.subject,
  message.body,
  message.format,
  CASE WHEN tracking.replied_at IS NOT NULL THEN 'replied' ELSE 'sent' END,
  tracking.reply_to_address,
  tracking.sent_at,
  COALESCE(tracking.replied_at, tracking.sent_at, tracking.created_at),
  tracking.created_at,
  COALESCE(tracking.replied_at, tracking.sent_at, tracking.created_at)
FROM (
  SELECT source.*,
    row_number() OVER (
      PARTITION BY source.campaign_queue_id, source.recipient_email
      ORDER BY source.created_at DESC
    ) AS thread_rank
  FROM public.email_reply_tracking AS source
  WHERE source.sent_at IS NOT NULL
) AS tracking
JOIN public.campaign_queue AS campaign ON campaign.id = tracking.campaign_queue_id
JOIN public.email_messages AS message ON message.id = tracking.message_id
JOIN public.smtp_configs AS smtp ON smtp.id = campaign.smtp_config_id
WHERE tracking.thread_rank = 1
  AND NOT EXISTS (
    SELECT 1 FROM public.email_message_threads AS existing
    WHERE existing.reply_to_address = tracking.reply_to_address
  );

UPDATE public.email_reply_tracking AS tracking
SET thread_id = thread.id
FROM public.email_message_threads AS thread
WHERE thread.reply_to_address = tracking.reply_to_address
  AND tracking.thread_id IS NULL;
