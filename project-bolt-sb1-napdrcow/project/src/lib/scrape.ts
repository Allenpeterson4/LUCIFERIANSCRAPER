import { supabase } from "@/lib/supabase";

export interface ScrapeQueueResponse {
  run_id: string;
  queued: true;
  total_domains: number;
  valid_domains: number;
  credits_remaining: number;
  source_type: "website" | "maps";
}

export interface ScrapeOptions {
  sourceType?: "website" | "maps";
  sourceQuery?: string;
  batchLabel?: string;
  intent?: string;
}

export function uniqueScrapedEmails(emails: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const rawEmail of emails) {
    const email = rawEmail.trim();
    const key = email.toLowerCase();
    if (key && !unique.has(key)) unique.set(key, email);
  }
  return [...unique.values()];
}

export async function scrapeDomains(
  domains: string[],
  accessToken: string,
  options: ScrapeOptions = {},
): Promise<ScrapeQueueResponse> {
  const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/scrape-emails`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
      },
      body: JSON.stringify({
        action: "enqueue",
        domains,
        source_type: options.sourceType,
        source_query: options.sourceQuery,
        batch_label: options.batchLabel,
        intent: options.intent,
      }),
    });
  } catch {
    throw new Error("Could not connect to the scraping service. Please check your internet connection and try again.");
  }

  if (response.status === 401) {
    await supabase.auth.signOut();
    throw new Error("Your session has expired. Please sign in again.");
  }
  if (!response.ok) {
    let message = `Scraping could not be queued (status ${response.status}).`;
    try {
      const errorBody = await response.json();
      if (typeof errorBody?.error === "string") message = errorBody.error;
    } catch {
      // Keep the status message for a non-JSON response.
    }
    throw new Error(message);
  }

  const data = await response.json() as Partial<ScrapeQueueResponse> & { error?: string };
  if (!data.run_id || !Number.isInteger(data.total_domains)) {
    throw new Error(data.error ?? "The scraping service returned an invalid queue receipt.");
  }
  return {
    run_id: data.run_id,
    queued: true,
    total_domains: Number(data.total_domains),
    valid_domains: Number(data.valid_domains ?? 0),
    credits_remaining: Number(data.credits_remaining ?? 0),
    source_type: data.source_type === "maps" ? "maps" : "website",
  };
}

export async function resumeScrapeRun(runId: string): Promise<void> {
  const { data, error } = await supabase.functions.invoke<{ success?: boolean; error?: string }>("scrape-emails", {
    body: { action: "resume", run_id: runId },
  });
  if (error) throw new Error(error.message);
  if (!data?.success) throw new Error(data?.error ?? "Could not resume this scrape batch.");
}
