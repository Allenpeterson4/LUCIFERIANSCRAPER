import { useEffect, useState } from "react";
import {
  BookOpen,
  BriefcaseBusiness,
  Coins,
  Download,
  Globe,
  House,
  Info,
  List,
  LogOut,
  MailSearch,
  MapPinned,
  Menu,
  MessageSquare,
  Moon,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  Target,
  X,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { usePwaInstall } from "@/lib/use-pwa-install";
import { BrandMark } from "@/components/BrandMark";

export type View = "home" | "about" | "mission" | "services" | "how-it-works" | "credits" | "settings" | "reset-password" | "scrape" | "domains" | "lists" | "verifier" | "messages" | "smtp" | "maps" | "login" | "signup";
const DEFAULT_DOCUMENT_TITLE = "NetVantage — Contact Discovery Platform";

interface HeaderProps {
  view: View;
  onNavigate: (v: View) => void;
}

interface HeaderCreditBalance {
  daily_remaining: number;
  purchased_credits: number;
  subscription_remaining: number;
  total_remaining: number;
  resets_at: string;
}

function readCachedCreditBalance(userId: string): HeaderCreditBalance | null {
  try {
    const raw = localStorage.getItem(`netvantage-credit-balance-v1:${userId}`);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const balance = value as Record<string, unknown>;
    if (
      typeof balance.daily_remaining !== "number" ||
      typeof balance.purchased_credits !== "number" ||
      typeof balance.subscription_remaining !== "number" ||
      typeof balance.total_remaining !== "number" ||
      typeof balance.resets_at !== "string"
    ) return null;
    return {
      daily_remaining: balance.daily_remaining,
      purchased_credits: balance.purchased_credits,
      subscription_remaining: balance.subscription_remaining,
      total_remaining: balance.total_remaining,
      resets_at: balance.resets_at,
    };
  } catch {
    return null;
  }
}

export function Header({ view, onNavigate }: HeaderProps) {
  const { user, signOut } = useAuth();
  const { isInstalled, installApp } = usePwaInstall();
  const userId = user?.id;
  const [mobileOpen, setMobileOpen] = useState(false);
  const [installHint, setInstallHint] = useState(false);
  const [creditBalanceSnapshot, setCreditBalanceSnapshot] = useState<{ userId: string; balance: HeaderCreditBalance | null } | null>(
    () => userId ? { userId, balance: readCachedCreditBalance(userId) } : null,
  );
  const [creditBalanceLoadError, setCreditBalanceLoadError] = useState(false);
  const creditBalance = creditBalanceSnapshot && creditBalanceSnapshot.userId === userId
    ? creditBalanceSnapshot.balance
    : null;
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const [blackTheme, setBlackTheme] = useState(
    () => localStorage.getItem("mailharvest-theme") === "black"
  );

  useEffect(() => {
    document.documentElement.classList.toggle("theme-black", blackTheme);
    localStorage.setItem("mailharvest-theme", blackTheme ? "black" : "light");
  }, [blackTheme]);

  useEffect(() => {
    if (!userId) {
      setCreditBalanceSnapshot(null);
      setCreditBalanceLoadError(false);
      return;
    }
    setCreditBalanceSnapshot({ userId, balance: readCachedCreditBalance(userId) });
    setCreditBalanceLoadError(false);
    let active = true;
    const loadCredits = async () => {
      const [balanceResult, subscriptionResult] = await Promise.all([
        supabase.rpc("get_my_credit_balance"),
        supabase.from("credit_subscriptions").select("credits_remaining")
          .lte("starts_at", new Date().toISOString()).gt("expires_at", new Date().toISOString()),
      ]);
      if (!active) return;
      if (balanceResult.error) {
        console.error("Could not load credit balance for header:", balanceResult.error.message);
        setCreditBalanceLoadError(true);
        return;
      }
      const result = Array.isArray(balanceResult.data) ? balanceResult.data[0] : balanceResult.data;
      if (!result) {
        console.error("Credit balance RPC returned no balance for the header.");
        setCreditBalanceLoadError(true);
        return;
      }
      if (subscriptionResult.error) console.error("Could not load subscription credit details for header:", subscriptionResult.error.message);
      const subscriptionRemaining = (subscriptionResult.data ?? []).reduce((total, item) => total + Number(item.credits_remaining), 0);
      const balance: HeaderCreditBalance = {
        daily_remaining: Number(result.daily_remaining),
        purchased_credits: Number(result.purchased_credits),
        subscription_remaining: subscriptionRemaining,
        total_remaining: Number(result.total_remaining),
        resets_at: result.resets_at,
      };
      setCreditBalanceSnapshot({ userId, balance });
      setCreditBalanceLoadError(false);
      try {
        localStorage.setItem(`netvantage-credit-balance-v1:${userId}`, JSON.stringify(balance));
      } catch (storageError) {
        console.warn("Could not cache credit balance for the header:", storageError);
      }
    };
    void loadCredits();
    const onCreditsUpdated = () => void loadCredits();
    const onWindowFocus = () => void loadCredits();
    window.addEventListener("credits-updated", onCreditsUpdated);
    window.addEventListener("focus", onWindowFocus);
    const interval = window.setInterval(loadCredits, 30000);
    return () => {
      active = false;
      window.removeEventListener("credits-updated", onCreditsUpdated);
      window.removeEventListener("focus", onWindowFocus);
      window.clearInterval(interval);
    };
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      setUnreadMessageCount(0);
      return;
    }

    let active = true;
    const loadUnreadCount = async () => {
      const { count, error } = await supabase.from("email_message_replies")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .eq("direction", "inbound")
        .is("read_at", null);
      if (!active) return;
      if (error) {
        console.error("Could not load unread message count:", error.message);
        return;
      }
      setUnreadMessageCount(count ?? 0);
    };

    void loadUnreadCount();
    const interval = window.setInterval(loadUnreadCount, 10000);
    const refresh = () => void loadUnreadCount();
    const channel = supabase.channel(`header-unread-replies:${userId}`)
      .on("postgres_changes", {
        event: "INSERT",
        schema: "public",
        table: "email_message_replies",
        filter: `user_id=eq.${userId}`,
      }, refresh)
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "email_message_replies",
        filter: `user_id=eq.${userId}`,
      }, refresh)
      .subscribe((status) => {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          console.error("Real-time unread reply counts are unavailable; periodic refresh will continue.");
        }
      });
    window.addEventListener("focus", refresh);
    window.addEventListener("unread-messages-changed", refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      void supabase.removeChannel(channel);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("unread-messages-changed", refresh);
    };
  }, [userId]);

  useEffect(() => {
    document.title = unreadMessageCount > 0
      ? `(${unreadMessageCount}) NetVantage — Messages`
      : DEFAULT_DOCUMENT_TITLE;
  }, [unreadMessageCount]);

  useEffect(() => () => {
    document.title = DEFAULT_DOCUMENT_TITLE;
  }, []);

  const themeToggle = (
    <button
      onClick={() => setBlackTheme((current) => !current)}
      className="shrink-0 rounded-lg p-1.5 text-primary-600 transition-colors hover:bg-primary-50 hover:text-primary-700 sm:p-2"
      aria-label={`Switch to ${blackTheme ? "light" : "black"} theme`}
      title={`Switch to ${blackTheme ? "light" : "black"} theme`}
    >
      {blackTheme ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );

  const handleInstall = async () => {
    const result = await installApp();
    setInstallHint(result === "unavailable");
  };

  const navIcon = (target: View) => {
    const size = 16;
    switch (target) {
      case "maps": return <MapPinned size={size} aria-hidden="true" />;
      case "domains": return <Globe size={size} aria-hidden="true" />;
      case "scrape": return <MailSearch size={size} aria-hidden="true" />;
      case "verifier": return <ShieldCheck size={size} aria-hidden="true" />;
      case "lists": return <List size={size} aria-hidden="true" />;
      case "messages": return <MessageSquare size={size} aria-hidden="true" />;
      case "smtp": return <Server size={size} aria-hidden="true" />;
      case "credits": return <Coins size={size} aria-hidden="true" />;
      case "settings": return <Settings size={size} aria-hidden="true" />;
      case "home": return <House size={size} aria-hidden="true" />;
      case "about": return <Info size={size} aria-hidden="true" />;
      case "mission": return <Target size={size} aria-hidden="true" />;
      case "services": return <BriefcaseBusiness size={size} aria-hidden="true" />;
      case "how-it-works": return <BookOpen size={size} aria-hidden="true" />;
      default: return null;
    }
  };

  const creditAction = (compact = false) => (
    <button
      type="button"
      onClick={() => {
        onNavigate("credits");
        setMobileOpen(false);
      }}
      title={creditBalance
        ? `${creditBalance.total_remaining.toLocaleString()} available credits: ${creditBalance.daily_remaining.toLocaleString()} daily + ${creditBalance.subscription_remaining.toLocaleString()} subscription + ${creditBalance.purchased_credits.toLocaleString()} purchased. Resets ${new Date(creditBalance.resets_at).toLocaleString()}.`
        : creditBalanceLoadError ? "Credit balance could not be refreshed. Open Credit Balance to retry." : "Credit balance is loading."}
      aria-label={creditBalance
        ? `Credit balance: ${creditBalance.total_remaining.toLocaleString()} available credits`
        : "Open credit balance"}
      className={`inline-flex min-h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-neutral-200 bg-white px-2.5 py-2 font-semibold text-neutral-800 hover:border-primary-300 hover:bg-neutral-50 hover:text-primary-700 ${compact ? "px-2 text-xs" : "gap-1.5 text-sm"}`}
    >
      <Coins size={compact ? 15 : 16} className="shrink-0 text-primary-600" />
      {creditBalance ? `${creditBalance.total_remaining.toLocaleString()} credits` : "Credits"}
    </button>
  );

  const navItem = (label: string, target: View, compact = false, showIcon = true, emphasized = false) => (
    <button
      onClick={() => {
        onNavigate(target);
        if (target === "messages") window.dispatchEvent(new Event("open-reply-inbox"));
        setMobileOpen(false);
      }}
      aria-label={target === "messages" && unreadMessageCount > 0
        ? `Messages, ${unreadMessageCount} unread`
        : label}
      className={`nav-item flex shrink-0 items-center whitespace-nowrap rounded-lg font-sans transition-colors ${
        emphasized
          ? "gap-2 px-3 py-2 text-sm font-bold"
          : compact ? "gap-1 px-0.5 py-2.5 text-xs font-semibold 2xl:text-sm" : "gap-2 px-3 py-2 text-sm font-medium"
      } ${
        view === target
          ? "nav-item-active text-primary-700 bg-primary-50"
          : "nav-item-idle text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100"
      }`}
    >
      {showIcon && navIcon(target)}
      <span>{label}</span>
      {target === "messages" && unreadMessageCount > 0 && (
        <span className="nav-unread-badge" aria-hidden="true">
          {unreadMessageCount > 99 ? "99+" : unreadMessageCount}
        </span>
      )}
    </button>
  );

  const logoutNavItem = (compact = false) => (
    <button
      type="button"
      onClick={() => {
        setMobileOpen(false);
        void signOut();
      }}
      className={`nav-item nav-item-idle flex shrink-0 items-center whitespace-nowrap rounded-lg font-sans text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900 ${
        compact ? "gap-1 px-0.5 py-2.5 text-xs font-semibold 2xl:text-sm" : "gap-2 px-3 py-2 text-sm font-medium"
      }`}
    >
      <LogOut size={compact ? 15 : 16} aria-hidden="true" />
      <span>Log out</span>
    </button>
  );

  const installNavItem = (compact = false, showIcon = true) => !isInstalled && (
    <button
      type="button"
      onClick={() => {
        void handleInstall();
        setMobileOpen(false);
      }}
      className={`install-app-button flex shrink-0 items-center whitespace-nowrap rounded-full font-sans font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
        compact ? "gap-1 px-1.5 py-2.5 text-xs 2xl:text-sm" : "gap-2 px-3 py-2 text-sm"
      }`}
    >
      {showIcon && <Download size={compact ? 15 : 16} aria-hidden="true" />}
      <span>Install App</span>
    </button>
  );

  const showHeader = view !== "login" && view !== "signup";

  if (!showHeader) return null;

  return (
    <header className="sticky top-0 z-40 glass border-b border-neutral-200/60">
      <div className="w-full px-2 sm:px-6 lg:px-8">
        <div className="flex h-16 items-center justify-between">
          <button
            onClick={() => onNavigate(user ? "scrape" : "home")}
            className="flex shrink-0 items-center"
          >
            <BrandMark markClassName="h-20 w-32 p-0 sm:w-40 xl:w-36 2xl:w-48" />
          </button>

          {user ? (
            <nav aria-label="Main navigation" className="header-desktop-nav hidden min-w-0 flex-1 items-center justify-start gap-0 whitespace-nowrap 2xl:ml-6 2xl:flex">
              {navItem("Map Scraping", "maps", true)}
              {navItem("Domain Scraping", "domains", true)}
              {navItem("Email Scraping", "scrape", true)}
              {navItem("Email Verifier", "verifier", true)}
              {navItem("Email Lists", "lists", true)}
              {navItem("Messages", "messages", true)}
              {navItem("SMTPs", "smtp", true)}
              {navItem("Credit Balance", "credits", true)}
              {navItem("Settings", "settings", true)}
              {themeToggle}
              {creditAction(true)}
              {logoutNavItem(true)}
              {installNavItem(true)}
            </nav>
          ) : (
            <nav aria-label="Main navigation" className="header-desktop-nav hidden min-w-0 flex-1 items-center justify-end gap-2 whitespace-nowrap xl:ml-auto xl:mr-4 xl:flex">
              {navItem("Home", "home", false, false, true)}
              {navItem("About Us", "about", false, false, true)}
              {navItem("Our Mission", "mission", false, false, true)}
              {navItem("Our Services", "services", false, false, true)}
              {navItem("How It Works", "how-it-works", false, false, true)}
            </nav>
          )}

          {!user && (
            <div className="hidden shrink-0 items-center gap-1 xl:flex">
              {themeToggle}
              <button
                onClick={() => onNavigate("login")}
                className="text-sm font-medium text-neutral-600 hover:text-neutral-900 px-3 py-2 rounded-lg hover:bg-neutral-100 transition-colors"
              >
                <span>Sign in</span>
              </button>
              <button
                onClick={() => onNavigate("signup")}
                className="text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 px-4 py-2 rounded-lg transition-colors"
              >
                <span>Get started</span>
              </button>
                {installNavItem(true, false)}
            </div>
          )}

          <div className={`flex shrink-0 items-center gap-0.5 sm:gap-1 ${user ? "2xl:hidden" : "xl:hidden"}`}>
            {themeToggle}
            {user && creditAction(true)}
            <button
              onClick={() => setMobileOpen((o) => !o)}
              className="relative flex min-h-10 min-w-10 items-center justify-center rounded-lg p-1.5 transition-colors hover:bg-neutral-100 sm:p-2"
              aria-label={mobileOpen
                ? "Close menu"
                : unreadMessageCount > 0
                  ? `Open menu, ${unreadMessageCount} unread messages`
                  : "Open menu"}
              aria-expanded={mobileOpen}
            >
              {mobileOpen ? <X size={20} /> : <Menu size={20} />}
              {unreadMessageCount > 0 && (
                <span className="nav-unread-badge absolute -right-1 -top-1" aria-hidden="true">
                  {unreadMessageCount > 99 ? "99+" : unreadMessageCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>

      {mobileOpen && (
        <div className={`${user ? "2xl:hidden" : "xl:hidden"} border-t border-neutral-200/60 bg-white px-4 py-3 space-y-1 animate-slide-in max-h-[calc(100vh-4rem)] overflow-y-auto`}>
          {user ? (
            <>
              {navItem("Map Scraping", "maps")}
              {navItem("Domain Scraping", "domains")}
              {navItem("Email Scraping", "scrape")}
              {navItem("Email Verifier", "verifier")}
              {navItem("Email Lists", "lists")}
              {navItem("Messages", "messages")}
              {navItem("SMTPs", "smtp")}
              {navItem("Credit Balance", "credits")}
              {navItem("Settings", "settings")}
              {logoutNavItem()}
              {installNavItem()}
            </>
          ) : (
            <>
              {navItem("Home", "home", false, false, true)}
              {navItem("About Us", "about", false, false, true)}
              {navItem("Our Mission", "mission", false, false, true)}
              {navItem("Our Services", "services", false, false, true)}
              {navItem("How It Works", "how-it-works", false, false, true)}
            </>
          )}
          <div className="pt-2 border-t border-neutral-100 flex flex-col gap-2">
            {installHint && <p role="status" className="px-3 text-xs text-neutral-500">Use your browser’s Install app or Add to Home Screen menu.</p>}
            {!user && (
              <>
                <button
                  onClick={() => {
                    onNavigate("login");
                    setMobileOpen(false);
                  }}
                  className="text-left text-sm font-medium text-neutral-600 px-3 py-2 rounded-lg hover:bg-neutral-100 transition-colors"
                >
                  <span>Sign in</span>
                </button>
                <button
                  onClick={() => {
                    onNavigate("signup");
                    setMobileOpen(false);
                  }}
                  className="text-left text-sm font-medium text-white bg-primary-600 px-4 py-2 rounded-lg transition-colors"
                >
                  <span>Get started</span>
                </button>
                {installNavItem(false, false)}
              </>
            )}
          </div>
        </div>
      )}
      {installHint && !mobileOpen && <p role="status" className="border-t border-neutral-100 px-6 py-2 text-right text-xs text-neutral-500">Use your browser's Install app or Add to Home Screen menu.</p>}
    </header>
  );
}
