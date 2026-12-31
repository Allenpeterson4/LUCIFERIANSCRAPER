import type { ReactNode } from "react";

type MetricTone = "blue" | "neutral" | "violet" | "green" | "primary" | "accent";

export interface ScrapeMetric {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  tone: MetricTone;
}

const toneClasses: Record<MetricTone, { border: string; label: string; value: string; detail: string }> = {
  blue: {
    border: "border-blue-200",
    label: "text-blue-800",
    value: "text-blue-900",
    detail: "text-blue-800",
  },
  neutral: {
    border: "border-neutral-300",
    label: "text-neutral-600",
    value: "text-neutral-900",
    detail: "text-neutral-600",
  },
  violet: {
    border: "border-violet-200",
    label: "text-violet-800",
    value: "text-violet-900",
    detail: "text-violet-800",
  },
  green: {
    border: "border-green-200",
    label: "text-green-800",
    value: "text-green-900",
    detail: "text-green-800",
  },
  primary: {
    border: "border-primary-200",
    label: "text-primary-700",
    value: "text-primary-700",
    detail: "text-neutral-500",
  },
  accent: {
    border: "border-accent-200",
    label: "text-accent-700",
    value: "text-accent-700",
    detail: "text-neutral-500",
  },
};

export function ScrapeMetricGrid({ metrics, label }: { metrics: readonly ScrapeMetric[]; label: string }) {
  return (
    <section aria-label={label} className="grid auto-rows-fr grid-cols-2 gap-2.5 sm:gap-4">
      {metrics.map((metric) => {
        const tone = toneClasses[metric.tone];
        return (
          <div key={metric.label} className={`flex h-full min-w-0 flex-col overflow-hidden rounded-xl border bg-white p-3 sm:p-4 ${tone.border}`}>
            <p className={`min-w-0 break-words text-[10px] font-semibold uppercase leading-4 tracking-wide sm:text-xs ${tone.label}`}>
              {metric.label}
            </p>
            <p className={`mt-1 min-w-0 break-words text-xl font-bold tabular-nums leading-tight sm:text-2xl ${tone.value}`}>
              {metric.value}
            </p>
            {metric.detail != null && (
              <p className={`mt-1 min-w-0 break-words text-[10px] leading-4 sm:text-xs ${tone.detail}`}>
                {metric.detail}
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}
