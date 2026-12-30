import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";

const SESSION_INITIALIZATION_TIMEOUT_MS = 12000;

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  loading: boolean;
  initializationError: string | null;
  signIn: (email: string, password: string) => Promise<{ error: string | null }>;
  signUp: (username: string, email: string, password: string) => Promise<{ error: string | null }>;
  signOut: () => Promise<void>;
  justSignedUp: boolean;
  clearJustSignedUp: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [initializationError, setInitializationError] = useState<string | null>(null);
  const [justSignedUp, setJustSignedUp] = useState(false);

  useEffect(() => {
    let active = true;
    const timeout = window.setTimeout(() => {
      if (!active) return;
      setInitializationError("Supabase authentication did not respond in time. Reload the page to try again.");
      setLoading(false);
    }, SESSION_INITIALIZATION_TIMEOUT_MS);

    void supabase.auth.getSession()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) throw error;
        setSession(data.session);
        setUser(data.session?.user ?? null);
        setInitializationError(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setInitializationError(
          error instanceof Error
            ? `Could not restore your session: ${error.message}`
            : "Could not restore your session. Reload the page to try again.",
        );
      })
      .finally(() => {
        if (!active) return;
        window.clearTimeout(timeout);
        setLoading(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
        if (!active) return;
      setSession(newSession);
      setUser(newSession?.user ?? null);
      setInitializationError(null);
      setLoading(false);
    });

    return () => {
      active = false;
      window.clearTimeout(timeout);
      listener.subscription.unsubscribe();
    };
  }, []);

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error: error?.message ?? null };
  };

  const signUp = async (username: string, email: string, password: string) => {
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { username: username.trim() } },
    });
    if (!error) setJustSignedUp(true);
    return { error: error?.message ?? null };
  };

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  const clearJustSignedUp = () => setJustSignedUp(false);

  return (
    <AuthContext.Provider value={{ session, user, loading, initializationError, signIn, signUp, signOut, justSignedUp, clearJustSignedUp }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
