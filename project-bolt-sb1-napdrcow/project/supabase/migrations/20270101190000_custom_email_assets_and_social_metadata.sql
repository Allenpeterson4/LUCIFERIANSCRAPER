ALTER TABLE public.email_messages
  ADD COLUMN IF NOT EXISTS html_logo_url text,
  ADD COLUMN IF NOT EXISTS html_social_links jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.email_message_threads
  ADD COLUMN IF NOT EXISTS html_logo_url text,
  ADD COLUMN IF NOT EXISTS html_social_links jsonb NOT NULL DEFAULT '{}'::jsonb;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'email-template-assets',
  'email-template-assets',
  true,
  2097152,
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/gif']::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = true,
    file_size_limit = 2097152,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "email_template_assets_public_read" ON storage.objects;
CREATE POLICY "email_template_assets_public_read" ON storage.objects
  FOR SELECT TO public
  USING (bucket_id = 'email-template-assets');

DROP POLICY IF EXISTS "users_upload_email_template_assets" ON storage.objects;
CREATE POLICY "users_upload_email_template_assets" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'email-template-assets'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "users_update_email_template_assets" ON storage.objects;
CREATE POLICY "users_update_email_template_assets" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'email-template-assets'
    AND (storage.foldername(name))[1] = auth.uid()::text
  )
  WITH CHECK (
    bucket_id = 'email-template-assets'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "users_delete_email_template_assets" ON storage.objects;
CREATE POLICY "users_delete_email_template_assets" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'email-template-assets'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );
