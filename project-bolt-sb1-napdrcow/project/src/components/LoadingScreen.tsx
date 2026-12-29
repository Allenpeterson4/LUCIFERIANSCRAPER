import { BrandMark } from "@/components/BrandMark";

interface LoadingScreenProps {
  message: string;
  overlay?: boolean;
}

export function LoadingScreen({ message, overlay = false }: LoadingScreenProps) {
  return (
    <div
      className={`fixed inset-0 z-[100] flex min-h-screen items-center justify-center px-6 ${
        overlay
          ? "bg-white/80 text-neutral-800 backdrop-blur-md"
          : "bg-gradient-to-br from-slate-950 via-slate-900 to-blue-950 text-white"
      }`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="w-full max-w-sm text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-white p-2 shadow-lg">
          <BrandMark markClassName="h-12 w-12" nameClassName="sr-only" />
        </div>
        <p className="mt-5 text-xl font-semibold tracking-tight">NetVantage</p>
        <p className={`mt-2 text-sm ${overlay ? "text-neutral-600" : "text-blue-100/80"}`}>{message}</p>
        <div className={`mx-auto mt-7 h-1 w-48 overflow-hidden rounded-full ${overlay ? "bg-neutral-200" : "bg-white/15"}`}>
          <div className={`preloader-progress h-full rounded-full ${overlay ? "bg-primary-600" : "bg-blue-300"}`} />
        </div>
      </div>
    </div>
  );
}
