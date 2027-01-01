import { useBranding } from "@/lib/use-branding";

interface BrandMarkProps {
  markClassName: string;
}

export function BrandMark({ markClassName }: BrandMarkProps) {
  const { branding } = useBranding();

  return (
    <img
      src={branding.logoUrl ?? "/pwa-icon-512.png"}
      alt="NetVantage logo"
      onError={(event) => {
        if (event.currentTarget.getAttribute("src") !== "/pwa-icon-512.png") {
          event.currentTarget.src = "/pwa-icon-512.png";
        }
      }}
      className={`${markClassName} block shrink-0 object-contain`}
    />
  );
}
