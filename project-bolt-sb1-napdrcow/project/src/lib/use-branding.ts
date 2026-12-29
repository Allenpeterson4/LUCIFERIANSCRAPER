import { useContext } from "react";
import { BrandingContext } from "@/lib/branding-context";

export function useBranding() {
  const context = useContext(BrandingContext);
  if (!context) throw new Error("useBranding must be used within BrandingProvider");
  return context;
}
