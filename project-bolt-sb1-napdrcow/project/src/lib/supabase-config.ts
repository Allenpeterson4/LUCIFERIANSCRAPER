export function getSupabaseConfigurationError(
  url: string | undefined,
  anonKey: string | undefined,
): string | null {
  if (!url?.trim() || !anonKey?.trim()) {
    return "This deployment is missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. Configure both environment variables and rebuild the app.";
  }

  try {
    const parsedUrl = new URL(url);
    if (
      !["http:", "https:"].includes(parsedUrl.protocol) ||
      !parsedUrl.hostname ||
      (parsedUrl.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsedUrl.hostname))
    ) {
      return "VITE_SUPABASE_URL must be an HTTPS Supabase URL (HTTP is allowed only for localhost development).";
    }
  } catch {
    return "VITE_SUPABASE_URL is not a valid URL. Correct the deployment environment and rebuild the app.";
  }

  return null;
}
