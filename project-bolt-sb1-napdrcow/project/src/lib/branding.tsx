import { useCallback, useEffect, useState, type ReactNode } from "react";
import { supabase } from "@/lib/supabase";
import { BrandingContext, type SiteBranding } from "@/lib/branding-context";

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState<SiteBranding>({ logoUrl: null, faviconUrl: null });
  const [error, setError] = useState("");

  const loadBranding = useCallback(async () => {
    try {
      const { data, error: loadError } = await supabase
        .from("site_branding")
        .select("logo_url,favicon_url")
        .eq("id", 1)
        .maybeSingle();
      if (loadError) {
        setError(loadError.message);
        return;
      }
      setError("");
      setBranding({
        logoUrl: data?.logo_url ?? null,
        faviconUrl: data?.favicon_url ?? null,
      });
    } catch (loadFailure) {
      setError(loadFailure instanceof Error ? loadFailure.message : "Could not load site branding.");
    }
  }, []);

  useEffect(() => {
    void loadBranding();
    window.addEventListener("site-branding-updated", loadBranding);
    return () => window.removeEventListener("site-branding-updated", loadBranding);
  }, [loadBranding]);

  useEffect(() => {
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) {
      favicon.href = branding.faviconUrl ?? "/pwa-icon.svg";
      if (branding.faviconUrl) favicon.removeAttribute("type");
      else favicon.type = "image/svg+xml";
    }
  }, [branding.faviconUrl]);

  return (
    <BrandingContext.Provider value={{ branding, error }}>
      {children}
    </BrandingContext.Provider>
  );
}
