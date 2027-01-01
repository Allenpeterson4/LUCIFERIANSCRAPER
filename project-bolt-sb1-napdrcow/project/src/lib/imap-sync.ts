import { supabase } from "@/lib/supabase";

export interface ImapSyncedFolder {
  path: string;
  specialUse: string | null;
}

export interface ImapSyncResult {
  success?: boolean;
  messages_checked?: number;
  folders?: ImapSyncedFolder[];
  errors?: string[];
  error?: string;
}

interface ImapSyncInvocation {
  data: ImapSyncResult | null;
  error: Error | null;
}

const inFlightSyncs = new Map<string, Promise<ImapSyncInvocation>>();
const MAX_SYNC_ATTEMPTS = 2;

function isTemporaryFunctionError(error: Error): boolean {
  if (error.name === "FunctionsFetchError" || error.name === "FunctionsRelayError") return true;
  if (!("context" in error) || !(error.context instanceof Response)) return false;
  return [502, 503, 504].includes(error.context.status);
}

function waitBeforeRetry(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 750));
}

async function invokeSync(accountId: string): Promise<ImapSyncInvocation> {
  let result: ImapSyncInvocation = { data: null, error: null };
  for (let attempt = 1; attempt <= MAX_SYNC_ATTEMPTS; attempt += 1) {
    const response = await supabase.functions.invoke<ImapSyncResult>("email-imap-sync", {
      body: { action: "sync_account", account_id: accountId },
    });
    result = {
      data: response.data,
      error: response.error,
    };
    if (!response.error || !isTemporaryFunctionError(response.error) || attempt === MAX_SYNC_ATTEMPTS) {
      return result;
    }
    await waitBeforeRetry();
  }
  return result;
}

export function syncImapAccount(accountId: string): Promise<ImapSyncInvocation> {
  const existing = inFlightSyncs.get(accountId);
  if (existing) return existing;

  const sync = invokeSync(accountId).finally(() => {
    if (inFlightSyncs.get(accountId) === sync) inFlightSyncs.delete(accountId);
  });
  inFlightSyncs.set(accountId, sync);
  return sync;
}
