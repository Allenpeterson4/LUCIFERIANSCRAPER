import { useCallback, useEffect, useState } from "react";
import { Lock } from "lucide-react";
import { AuthProvider, useAuth } from "@/lib/auth";
import { BrandingProvider } from "@/lib/branding";
import { supabase } from "@/lib/supabase";
import { LoadingScreen } from "@/components/LoadingScreen";
import { Header, type View } from "@/components/Header";
import { Landing } from "@/components/Landing";
import { ScrapeTool } from "@/components/ScrapeTool";
import { DomainScraping } from "@/components/DomainScraping";
import { ScrapingErrorBoundary } from "@/components/ScrapingErrorBoundary";
import { LoginPage } from "@/components/LoginPage";
import { SignupPage } from "@/components/SignupPage";
import { SmtpSettingsPage } from "@/components/SmtpSettingsPage";
import { MessageManager } from "@/components/MessageManager";
import { EmailListsPage } from "@/components/EmailListsPage";
import { EmailVerifierPage } from "@/components/EmailVerifierPage";
import { MapsScraperPage } from "@/components/MapsScraperPage";
import { AdminDashboard } from "@/components/AdminDashboard";
import { AboutUsPage, HowItWorksPage, OurMissionPage, OurServicesPage } from "@/components/PublicInfoPages";
import { CreditWalletPage } from "@/components/CreditWalletPage";
import { AccountSettingsPage } from "@/components/AccountSettingsPage";
import { ResetPasswordPage } from "@/components/ResetPasswordPage";
import type { ScrapeCampaignBatch } from "@/lib/types";

const MINIMUM_SPLASH_DURATION_MS = 4500;
const IMAP_SYNC_INTERVAL_MS = 5_000;

const routeViews: Record<string, View> = {
  "/": "home",
  "/about": "about",
  "/our-mission": "mission",
  "/our-services": "services",
  "/how-it-works": "how-it-works",
  "/credits": "credits",
  "/settings": "settings",
  "/reset-password": "reset-password",
  "/scrape": "scrape",
  "/domain-scraping": "domains",
  "/email-lists": "lists",
  "/email-verifier": "verifier",
  "/messages": "messages",
  "/smtp": "smtp",
  "/maps": "maps",
  "/login": "login",
  "/signup": "signup",
};

const routeAliases: Record<string, View> = {
  "/smtps": "smtp",
  "/credit-balance": "credits",
};

const viewPaths: Partial<Record<View, string>> = Object.fromEntries(
  Object.entries(routeViews).map(([path, view]) => [view, path])
);

function initialView(): View {
  if (new URLSearchParams(window.location.search).has("wallet_reference")) return "credits";
  return routeViews[window.location.pathname] ?? routeAliases[window.location.pathname] ?? "home";
}

function AppContent() {
  const { user, loading, initializationError, justSignedUp, clearJustSignedUp, signOut } = useAuth();
  const [splashElapsed, setSplashElapsed] = useState(false);
  const [view, setView] = useState<View>(initialView);
  const [adminRoute, setAdminRoute] = useState(() => window.location.pathname === "/admin" || window.location.pathname === "/admin/login");
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [pendingDomains, setPendingDomains] = useState<string[]>([]);
  const [pendingIntent, setPendingIntent] = useState("");
  const [pendingVerificationBatch, setPendingVerificationBatch] = useState<ScrapeCampaignBatch | null>(null);
  const [pendingCampaign, setPendingCampaign] = useState<ScrapeCampaignBatch | null>(null);
  const [pendingReminder, setPendingReminder] = useState<ScrapeCampaignBatch | null>(null);

  useEffect(() => {
    const timeout = window.setTimeout(() => setSplashElapsed(true), MINIMUM_SPLASH_DURATION_MS);
    return () => window.clearTimeout(timeout);
  }, []);

  const redirectFromAdminRoute = useCallback(() => {
    window.history.replaceState(null, "", "/");
    setAdminRoute(false);
    setView(user ? "scrape" : "login");
  }, [user]);

  const refreshSystemSettings = useCallback(async () => {
    const { data } = await supabase.from("system_settings").select("maintenance_mode").eq("id", 1).maybeSingle();
    setMaintenanceMode(Boolean(data?.maintenance_mode));
  }, []);

  useEffect(() => {
    void refreshSystemSettings();
    window.addEventListener("system-settings-updated", refreshSystemSettings);
    return () => window.removeEventListener("system-settings-updated", refreshSystemSettings);
  }, [refreshSystemSettings]);

  useEffect(() => {
    if (!user?.id) return;
    let active = true;
    let delayMs = IMAP_SYNC_INTERVAL_MS;
    let timer = 0;
    const poll = async () => {
      if (!active) return;
      if (document.visibilityState !== "visible") {
        timer = window.setTimeout(() => void poll(), delayMs);
        return;
      }
      const errors: string[] = [];
      const folders = new Map<string, { path: string; specialUse: string | null }>();
      let messagesChecked = 0;
      try {
        const accounts: Array<{ id: string; from_email: string; imap_host: string | null }> = [];
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await supabase.from("smtp_configs")
            .select("id,from_email,imap_host")
            .not("imap_host", "is", null)
            .order("created_at", { ascending: true })
            .range(offset, offset + 999);
          if (error) throw new Error(`Could not load IMAP accounts: ${error.message}`);
          accounts.push(...((data as typeof accounts | null) ?? []));
          if ((data ?? []).length < 1000) break;
        }
        for (const account of accounts) {
          if (!account.imap_host?.trim()) continue;
          const { data, error } = await supabase.functions.invoke<{
            success?: boolean;
            messages_checked?: number;
            folders?: Array<{ path: string; specialUse: string | null }>;
            errors?: string[];
            error?: string;
          }>("email-imap-sync", { body: { action: "sync_account", config_id: account.id } });
          if (error || !data?.success) {
            errors.push(`${account.from_email}: ${error?.message ?? data?.errors?.join("; ") ?? data?.error ?? "Sync failed."}`);
            continue;
          }
          messagesChecked += data.messages_checked ?? 0;
          for (const folder of data.folders ?? []) folders.set(folder.path, folder);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : "An unexpected IMAP sync error occurred.");
      }
      if (!active) return;
      const success = errors.length === 0;
      window.dispatchEvent(new CustomEvent("netvantage-imap-sync", {
        detail: { success, messagesChecked, folders: [...folders.values()], errors },
      }));
      delayMs = success ? IMAP_SYNC_INTERVAL_MS : Math.min(delayMs * 2, 5 * 60_000);
      timer = window.setTimeout(() => void poll(), delayMs);
    };
    timer = window.setTimeout(() => void poll(), 1000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [user?.id]);

  useEffect(() => {
    if (loading) return;

    const syncAdminRoute = () => {
      const path = window.location.pathname;
      if (path === "/admin" || path === "/admin/login") {
        setAdminRoute(true);
        if (path === "/admin" && !user) window.history.replaceState(null, "", "/admin/login");
        return;
      }

      setAdminRoute(false);
      if (new URLSearchParams(window.location.search).has("wallet_reference")) {
        setView("credits");
        return;
      }
      const routedView = routeViews[path] ?? routeAliases[path];
      if (routedView) {
        setView(routedView);
      } else if (path.startsWith("/admin/")) {
        window.history.replaceState(null, "", "/");
        setView(user ? "scrape" : "login");
      } else {
        window.history.replaceState(null, "", "/");
        setView("home");
      }
    };

    syncAdminRoute();
    window.addEventListener("popstate", syncAdminRoute);
    return () => window.removeEventListener("popstate", syncAdminRoute);
  }, [loading, user]);

  useEffect(() => {
    if (justSignedUp && user) {
      setView("scrape");
      window.history.replaceState(null, "", "/scrape");
      clearJustSignedUp();
    }
  }, [justSignedUp, user, clearJustSignedUp]);

  useEffect(() => {
    if (user && (view === "home" || view === "login" || view === "signup")) {
      setView("scrape");
      window.history.replaceState(null, "", "/scrape");
    }
    if (!user && !["home", "about", "mission", "services", "how-it-works", "login", "signup", "reset-password"].includes(view)) {
      setView("home");
      window.history.replaceState(null, "", "/");
    }
  }, [user, view]);

  if (window.location.pathname === "/admin/login" && !user) {
    return (
      <LoginPage
        adminLogin
        onNavigate={(target) => {
          window.history.replaceState(null, "", "/");
          setAdminRoute(false);
          setView(target);
          setSplashElapsed(true);
        }}
      />
    );
  }

  if (loading || (!splashElapsed && !adminRoute)) return <LoadingScreen message="Preparing your workspace" />;

  if (initializationError) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-neutral-50 px-4">
        <section role="alert" className="w-full max-w-lg rounded-2xl border border-neutral-200 bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-semibold">Could not load your workspace</h1>
          <p className="mt-3 text-sm text-neutral-600">{initializationError}</p>
          <button
            onClick={() => window.location.reload()}
            className="mt-5 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-700"
          >
            Reload workspace
          </button>
        </section>
      </main>
    );
  }

  if (adminRoute) {
    return (
      <div className="min-h-screen bg-neutral-50">
        <main>
          {user ? (
            <AdminDashboard onUnauthorized={redirectFromAdminRoute} />
          ) : (
            <LoginPage
              adminLogin
              onNavigate={(target) => {
                window.history.replaceState(null, "", "/");
                setAdminRoute(false);
                navigate(target);
              }}
            />
          )}
        </main>
      </div>
    );
  }

  if (maintenanceMode) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-neutral-50 px-4">
        <section className="max-w-lg text-center">
          <h1 className="text-2xl font-semibold">Temporarily unavailable</h1>
          <p className="mt-3 text-neutral-600">NetVantage is in maintenance mode. Please try again later.</p>
          {user && (
            <button onClick={() => void signOut()} className="mt-5 text-sm font-medium text-primary-700 hover:underline">
              Sign out
            </button>
          )}
        </section>
      </main>
    );
  }

  const navigate = (v: View) => {
    if (!user && !["home", "about", "mission", "services", "how-it-works", "login", "signup"].includes(v)) {
      setView("home");
      return;
    }
    setView(v);
    window.history.pushState(null, "", viewPaths[v] ?? "/");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const sendDomainsToScraper = (domains: string[], intent = "") => {
    setPendingDomains(domains);
    setPendingIntent(intent);
    setView("scrape");
    window.history.pushState(null, "", "/scrape");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const sendBatchToMessageManager = (batch: ScrapeCampaignBatch) => {
    setPendingReminder(null);
    setPendingCampaign(batch);
    setView("messages");
    window.history.pushState(null, "", "/messages");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const sendReminderToMessageManager = (batch: ScrapeCampaignBatch) => {
    setPendingCampaign(null);
    setPendingReminder(batch);
    setView("messages");
    window.history.pushState(null, "", "/messages");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const sendScrapeBatchToVerifier = (batch: ScrapeCampaignBatch) => {
    setPendingVerificationBatch(batch);
    navigate("verifier");
  };

  const isAuthPage = view === "login" || view === "signup" || view === "reset-password";

  const lockedView = (
    <div className="max-w-md mx-auto px-4 py-24 text-center animate-fade-in">
      <div className="w-14 h-14 rounded-2xl bg-primary-50 text-primary-600 flex items-center justify-center mx-auto mb-4">
        <Lock size={24} />
      </div>
      <h2 className="text-xl font-semibold mb-2">Sign in to continue</h2>
      <p className="text-neutral-500 text-sm">
        You need an account to use this feature and save your history.
      </p>
      <button
        onClick={() => navigate("login")}
        className="mt-5 inline-flex items-center gap-2 bg-primary-600 hover:bg-primary-700 text-white font-medium px-5 py-2.5 rounded-lg transition-colors text-sm"
      >
        Go to sign in
      </button>
    </div>
  );

  return (
    <div className="min-h-screen bg-neutral-50">
      {!isAuthPage && <Header view={view} onNavigate={navigate} />}
      <main>
        {view === "home" && !user && <Landing onNavigate={navigate} />}
        {view === "about" && <AboutUsPage onNavigate={navigate} />}
        {view === "mission" && <OurMissionPage onNavigate={navigate} />}
        {view === "services" && <OurServicesPage onNavigate={navigate} />}
        {view === "how-it-works" && <HowItWorksPage onNavigate={navigate} />}
        {view === "credits" && (user ? <CreditWalletPage /> : lockedView)}
        {view === "settings" && (user ? <AccountSettingsPage /> : lockedView)}
        {view === "login" && !user && <LoginPage onNavigate={navigate} />}
        {view === "signup" && !user && <SignupPage onNavigate={navigate} />}
        {view === "reset-password" && <ResetPasswordPage onNavigate={navigate} />}
        {view === "scrape" &&
          (user ? (
            <ScrapingErrorBoundary key={view}>
              <ScrapeTool
                pendingDomains={pendingDomains}
                pendingIntent={pendingIntent}
                onPendingConsumed={() => {
                  setPendingDomains([]);
                }}
                onSendCampaign={sendBatchToMessageManager}
                onSendToVerifier={sendScrapeBatchToVerifier}
              />
            </ScrapingErrorBoundary>
          ) : lockedView)}
        {view === "domains" &&
          (user ? (
            <ScrapingErrorBoundary key={view}>
              <DomainScraping onNavigate={navigate} onSendToScraper={sendDomainsToScraper} onSendCampaign={sendBatchToMessageManager} />
            </ScrapingErrorBoundary>
          ) : lockedView)}
        {view === "lists" && (user ? <EmailListsPage onSendCampaign={sendBatchToMessageManager} onSendReminder={sendReminderToMessageManager} /> : lockedView)}
        {view === "verifier" && (user ? (
          <EmailVerifierPage
            initialBatch={pendingVerificationBatch}
            onBatchConsumed={() => setPendingVerificationBatch(null)}
            onSendMessage={sendBatchToMessageManager}
          />
        ) : lockedView)}
        {view === "messages" && (user ? <MessageManager
          initialBatch={pendingCampaign}
          onBatchConsumed={() => setPendingCampaign(null)}
          initialReminder={pendingReminder}
          onReminderConsumed={() => setPendingReminder(null)}
        /> : lockedView)}
        {view === "smtp" && (user ? <SmtpSettingsPage /> : lockedView)}
        {view === "maps" && (user ? <MapsScraperPage onSendCampaign={sendBatchToMessageManager} onSendDomainsToScraper={sendDomainsToScraper} /> : lockedView)}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <BrandingProvider>
      <AuthProvider>
        <AppContent />
      </AuthProvider>
    </BrandingProvider>
  );
}
