import { createClient } from "@supabase/supabase-js";
import { getSupabaseConfigurationError } from "@/lib/supabase-config";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

const configurationError = getSupabaseConfigurationError(supabaseUrl, supabaseAnonKey);
if (configurationError) {
  throw new Error(configurationError);
}

if (!supabaseUrl || !supabaseAnonKey) throw new Error("Supabase configuration validation failed.");

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: {
    fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }),
  },
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});
