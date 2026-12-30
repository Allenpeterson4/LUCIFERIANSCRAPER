import { useEffect, useState } from "react";
import {
  BookOpen,
  BriefcaseBusiness,
  Coins,
  Download,
  Globe,
  House,
  Info,
  LogIn,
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
  UserPlus,
  X,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { usePwaInstall } from "@/lib/use-pwa-install";
import { BrandMark } from "@/components/BrandMark";

export type View = "home" | "about" | "mission" | "services" | "how-it-works" | "credits" | "settings" | "reset-password" | "scrape" | "domains" | "lists" | "verifier" | "messages" | "smtp" | "maps" | "login" | "signup";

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
  const creditBalance = creditBalanceSnapshot?.userId === userId ? creditBalanceSnapshot.balance : null;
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
    window.addEventListener("focus", refresh);
    window.addEventListener("unread-messages-changed", refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("unread-messages-changed", refresh);
    };
  }, [userId]);

  const themeToggle = (
    <button
      onClick={() => setBlackTheme((current) => !current)}
      className="rounded-lg p-1.5 text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:p-2"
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
    switch (target) {
      case "maps": return <MapPinned size={16} aria-hidden="true" />;
      case "domains": return <Globe size={16} aria-hidden="true" />;
      case "scrape": return <MailSearch size={16} aria-hidden="true" />;
      case "verifier": return <ShieldCheck size={16} aria-hidden="true" />;
      case "lists": return <List size={16} aria-hidden="true" />;
      case "messages": return <MessageSquare size={16} aria-hidden="true" />;
      case "smtp": return <Server size={16} aria-hidden="true" />;
      case "credits": return <Coins size={16} aria-hidden="true" />;
      case "settings": return <Settings size={16} aria-hidden="true" />;
      case "home": return <House size={16} aria-hidden="true" />;
      case "about": return <Info size={16} aria-hidden="true" />;
      case "mission": return <Target size={16} aria-hidden="true" />;
      case "services": return <BriefcaseBusiness size={16} aria-hidden="true" />;
      case "how-it-works": return <BookOpen size={16} aria-hidden="true" />;
      default: return null;
    }
  };

  const creditAction = (compact = false) => (
    <button
      type="button"
      onClick={() => onNavigate("credits")}
      title={creditBalance
        ? `${creditBalance.total_remaining.toLocaleString()} available credits: ${creditBalance.daily_remaining.toLocaleString()} daily + ${creditBalance.subscription_remaining.toLocaleString()} subscription + ${creditBalance.purchased_credits.toLocaleString()} purchased. Resets ${new Date(creditBalance.resets_at).toLocaleString()}.`
        : creditBalanceLoadError ? "Credit balance could not be refreshed. Open Credit Balance to retry." : "Credit balance is loading."}
      aria-label={creditBalance
        ? `Credit balance: ${creditBalance.total_remaining.toLocaleString()} available credits`
        : "Open credit balance"}
      className={`inline-flex min-h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg font-medium text-neutral-700 hover:bg-neutral-100 hover:text-primary-700 ${compact ? "px-2 py-2 text-xs sm:gap-1.5 sm:px-2 sm:text-sm" : "gap-1.5 px-2.5 py-2 text-sm"}`}
    >
      <Coins size={compact ? 14 : 16} className="shrink-0 text-primary-600" />
      {creditBalance ? (
        compact ? <>
          <span className="sm:hidden">{creditBalance.total_remaining.toLocaleString()}</span>
          <span className="hidden sm:inline">{creditBalance.total_remaining.toLocaleString()} credits</span>
        </> : `${creditBalance.total_remaining.toLocaleString()} credits`
      ) : "Credits"}
    </button>
  );

  const navItem = (label: string, target: View) => (
    <button
      onClick={() => {
        onNavigate(target);
        setMobileOpen(false);
      }}
      aria-label={target === "messages" && unreadMessageCount > 0
        ? `Messages, ${unreadMessageCount} unread`
        : label}
      className={`nav-item flex items-center gap-2 px-3 py-2 rounded-lg font-sans text-sm font-medium transition-colors ${
        view === target
          ? "nav-item-active text-primary-700 bg-primary-50"
          : "nav-item-idle text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100"
      }`}
    >
      {navIcon(target)}
      <span>{label}</span>
      {target === "messages" && unreadMessageCount > 0 && (
        <span className="nav-unread-badge" aria-hidden="true">
          {unreadMessageCount > 99 ? "99+" : unreadMessageCount}
        </span>
      )}
    </button>
  );

  const showHeader = view !== "login" && view !== "signup";

  if (!showHeader) return null;

  return (
    <header className="sticky top-0 z-40 glass border-b border-neutral-200/60">
      <div className="w-full px-2 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16">
          <button
            onClick={() => onNavigate(user ? "scrape" : "home")}
            className="flex items-center gap-2"
          >
            <BrandMark markClassName="h-8 w-8 sm:h-9 sm:w-9" nameClassName="sr-only" />
          </button>

          {user ? (
            <nav className="hidden xl:flex items-center gap-0 whitespace-nowrap">
              {navItem("Maps", "maps")}
              {navItem("Domain Scraping", "domains")}
              {navItem("Email Scraping", "scrape")}
              {navItem("Email Verifier", "verifier")}
              {navItem("Email Lists", "lists")}
              {navItem("Messages", "messages")}
              {navItem("SMTPs", "smtp")}
            </nav>
          ) : (
            <nav className="hidden lg:flex items-center gap-1">
              {navItem("Home", "home")}
              {navItem("About Us", "about")}
              {navItem("Our Mission", "mission")}
              {navItem("Our Services", "services")}
              {navItem("How It Works", "how-it-works")}
            </nav>
          )}

          <div className={`${user ? "hidden xl:flex" : "hidden lg:flex"} items-center gap-2`}>
            {themeToggle}
            {!isInstalled && <button onClick={() => void handleInstall()} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700"><Download size={15} />Install App</button>}
            {!user && (
              <>
                <button
                  onClick={() => onNavigate("login")}
                  className="text-sm font-medium text-neutral-600 hover:text-neutral-900 px-3 py-2 rounded-lg hover:bg-neutral-100 transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5"><LogIn size={15} />Sign in</span>
                </button>
                <button
                  onClick={() => onNavigate("signup")}
                  className="text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 px-4 py-2 rounded-lg transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5"><UserPlus size={15} />Get started</span>
                </button>
              </>
            )}
            {user && (
              <div className="ml-1 flex items-center gap-1 border-l border-neutral-200 pl-2">
              {creditAction()}
              <button
                type="button"
                onClick={() => onNavigate("settings")}
                className="rounded-lg p-2 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
                aria-label="Settings"
                title="Settings"
              >
                <Settings size={18} />
              </button>
              <button
                type="button"
                onClick={() => void signOut()}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
                aria-label="Log out"
                title="Log out"
              >
                <LogOut size={17} />Log out
              </button>
              </div>
            )}
          </div>

          <div className={`${user ? "flex xl:hidden" : "flex lg:hidden"} items-center gap-0.5 sm:gap-1`}>
            {themeToggle}
            {user && creditAction(true)}
            <button
              onClick={() => setMobileOpen((o) => !o)}
              className="rounded-lg p-1.5 transition-colors hover:bg-neutral-100 sm:p-2"
              aria-label={mobileOpen ? "Close menu" : "Open menu"}
              aria-expanded={mobileOpen}
            >
              {mobileOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
          </div>
        </div>
      </div>

      {mobileOpen && (
        <div className={`${user ? "xl:hidden" : "lg:hidden"} border-t border-neutral-200/60 bg-white px-4 py-3 space-y-1 animate-slide-in max-h-[calc(100vh-4rem)] overflow-y-auto`}>
          {user ? (
            <>
              {navItem("Maps", "maps")}
              {navItem("Domain Scraping", "domains")}
              {navItem("Email Scraping", "scrape")}
              {navItem("Email Verifier", "verifier")}
              {navItem("Email Lists", "lists")}
              {navItem("Messages", "messages")}
              {navItem("SMTPs", "smtp")}
              {navItem("Credit Balance", "credits")}
              {navItem("Settings", "settings")}
              <button
                type="button"
                onClick={() => {
                  void signOut();
                  setMobileOpen(false);
                }}
                className="nav-item nav-item-idle flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-sans text-sm font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900"
              >
                <LogOut size={16} aria-hidden="true" />Log out
              </button>
            </>
          ) : (
            <>
              {navItem("Home", "home")}
              {navItem("About Us", "about")}
              {navItem("Our Mission", "mission")}
              {navItem("Our Services", "services")}
              {navItem("How It Works", "how-it-works")}
            </>
          )}
          <div className="pt-2 border-t border-neutral-100 flex flex-col gap-2">
            {!isInstalled && <button onClick={() => void handleInstall()} className="flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium text-neutral-700"><Download size={16} />Install App</button>}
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
                  <span className="inline-flex items-center gap-1.5"><LogIn size={15} />Sign in</span>
                </button>
                <button
                  onClick={() => {
                    onNavigate("signup");
                    setMobileOpen(false);
                  }}
                  className="text-left text-sm font-medium text-white bg-primary-600 px-4 py-2 rounded-lg transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5"><UserPlus size={15} />Get started</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {installHint && !mobileOpen && <p role="status" className="border-t border-neutral-100 px-6 py-2 text-right text-xs text-neutral-500">Use your browser's Install app or Add to Home Screen menu.</p>}
    </header>
  );
}
