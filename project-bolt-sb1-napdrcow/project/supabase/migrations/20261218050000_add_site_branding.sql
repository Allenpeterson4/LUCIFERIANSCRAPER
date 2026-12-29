CREATE TABLE IF NOT EXISTS public.site_branding (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  logo_url text,
  favicon_url text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

ALTER TABLE public.site_branding ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.site_branding TO anon, authenticated;
GRANT INSERT, UPDATE ON public.site_branding TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.site_branding TO service_role;

DROP POLICY IF EXISTS "public_read_site_branding" ON public.site_branding;
CREATE POLICY "public_read_site_branding" ON public.site_branding
  FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "admins_insert_site_branding" ON public.site_branding;
CREATE POLICY "admins_insert_site_branding" ON public.site_branding
  FOR INSERT TO authenticated WITH CHECK (public.is_mailharvest_admin());

DROP POLICY IF EXISTS "admins_update_site_branding" ON public.site_branding;
CREATE POLICY "admins_update_site_branding" ON public.site_branding
  FOR UPDATE TO authenticated
  USING (public.is_mailharvest_admin())
  WITH CHECK (public.is_mailharvest_admin());

INSERT INTO public.site_branding (id) VALUES (1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'site-branding',
  'site-branding',
  true,
  2097152,
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon']::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = true,
    file_size_limit = 2097152,
    allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon']::text[];

DROP POLICY IF EXISTS "public_read_site_branding_assets" ON storage.objects;
CREATE POLICY "public_read_site_branding_assets" ON storage.objects
  FOR SELECT TO public USING (bucket_id = 'site-branding');

DROP POLICY IF EXISTS "admins_upload_site_branding_assets" ON storage.objects;
CREATE POLICY "admins_upload_site_branding_assets" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'site-branding' AND public.is_mailharvest_admin());

DROP POLICY IF EXISTS "admins_update_site_branding_assets" ON storage.objects;
CREATE POLICY "admins_update_site_branding_assets" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'site-branding' AND public.is_mailharvest_admin())
  WITH CHECK (bucket_id = 'site-branding' AND public.is_mailharvest_admin());
