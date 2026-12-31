import { useCallback, useEffect, useState, type ReactNode } from "react";
import { supabase } from "@/lib/supabase";
import { BrandingContext, type SiteBranding } from "@/lib/branding-context";

const BRANDING_CACHE_KEY = "netvantage-site-branding-v1";

function readCachedBranding(): SiteBranding {
  try {
    const raw = localStorage.getItem(BRANDING_CACHE_KEY);
    if (!raw) return { logoUrl: null, faviconUrl: null };
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return { logoUrl: null, faviconUrl: null };
    const cached = value as Record<string, unknown>;
    return {
      logoUrl: typeof cached.logoUrl === "string" ? cached.logoUrl : null,
      faviconUrl: typeof cached.faviconUrl === "string" ? cached.faviconUrl : null,
    };
  } catch (error) {
    console.warn("Could not read cached site branding:", error);
    return { logoUrl: null, faviconUrl: null };
  }
}

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState<SiteBranding>(readCachedBranding);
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
      const nextBranding = {
        logoUrl: data?.logo_url ?? null,
        faviconUrl: data?.favicon_url ?? null,
      };
      setBranding(nextBranding);
      try {
        localStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(nextBranding));
      } catch (storageError) {
        console.warn("Could not cache site branding:", storageError);
      }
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
