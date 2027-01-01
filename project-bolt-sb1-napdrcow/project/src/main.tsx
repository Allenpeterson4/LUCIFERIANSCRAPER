import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { getSupabaseConfigurationError } from "./lib/supabase-config";
import "./index.css";

try {
  document.documentElement.classList.toggle("theme-black", localStorage.getItem("mailharvest-theme") === "black");
} catch (error) {
  console.warn("Could not restore the saved theme before startup.", error);
}

function startupErrorScreen(message: string) {
  return (
    <main role="alert" className="flex min-h-screen items-center justify-center bg-neutral-50 px-4">
      <section className="w-full max-w-lg rounded-2xl border border-neutral-200 bg-white p-8 text-center shadow-sm">
        <h1 className="text-xl font-semibold text-neutral-900">NetVantage could not start</h1>
        <p className="mt-3 break-words text-sm text-neutral-600">{message}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-5 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-primary-700"
        >
          Reload page
        </button>
      </section>
    </main>
  );
}

const configurationError = getSupabaseConfigurationError(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
);
const rootElement = document.getElementById("root");

if (!rootElement) {
  const message = "The application root element is missing from this page.";
  console.error(message);
  document.body.replaceChildren(Object.assign(document.createElement("main"), { textContent: message }));
} else {
  const root = createRoot(rootElement);
  if (configurationError) {
    root.render(startupErrorScreen(configurationError));
  } else {
    void Promise.all([import("./App.tsx"), import("./lib/pwa-install.tsx")])
      .then(([{ default: App }, { PwaInstallProvider }]) => {
        root.render(
          <StrictMode>
            <AppErrorBoundary>
              <PwaInstallProvider>
                <App />
              </PwaInstallProvider>
            </AppErrorBoundary>
          </StrictMode>,
        );
      })
      .catch((error: unknown) => {
        console.error("Application startup failed:", error);
        root.render(startupErrorScreen(error instanceof Error ? error.message : "An unexpected startup error occurred."));
      });
  }
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch((error: unknown) => {
      console.warn("The service worker could not be registered; the app remains available.", error);
    });
  });
}
