import { createContext } from "react";

export interface SiteBranding {
  logoUrl: string | null;
  faviconUrl: string | null;
}

export interface BrandingContextValue {
  branding: SiteBranding;
  error: string;
}

export const BrandingContext = createContext<BrandingContextValue | null>(null);
