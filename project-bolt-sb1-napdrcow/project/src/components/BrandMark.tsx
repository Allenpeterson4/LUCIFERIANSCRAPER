import { useBranding } from "@/lib/use-branding";

interface BrandMarkProps {
  markClassName: string;
  nameClassName?: string;
}

export function BrandMark({ markClassName, nameClassName = "text-lg font-bold" }: BrandMarkProps) {
  const { branding } = useBranding();

  return (
    <span className="inline-flex items-center gap-2">
      <img
        src={branding.logoUrl ?? "/pwa-icon.svg"}
        alt=""
        onError={(event) => { event.currentTarget.src = "/pwa-icon.svg"; }}
        className={`${markClassName} shrink-0 rounded-xl object-contain`}
      />
      <span className={nameClassName}>NetVantage</span>
    </span>
  );
}
