import { useBranding } from "@/lib/use-branding";

const BRAND_NAME = "NetVantage";

interface BrandMarkProps {
  markClassName: string;
  nameClassName?: string;
}

export function BrandMark({ markClassName, nameClassName = "text-lg font-bold" }: BrandMarkProps) {
  const { branding } = useBranding();

  return (
    <span role="img" aria-label={BRAND_NAME} className="inline-flex items-center gap-2">
      <img
        src={branding.logoUrl ?? "/pwa-icon.svg"}
        alt=""
        onError={(event) => { event.currentTarget.src = "/pwa-icon.svg"; }}
        className={`${markClassName} shrink-0 rounded-xl object-contain`}
      />
      <span className={nameClassName}>{BRAND_NAME}</span>
    </span>
  );
}
