export interface DirectoryPreview {
  preview_id: string;
  directory_url: string;
  source_type: string;
  total_listings: number;
  intent: string;
}

export interface DomainParseQueueResponse {
  run_id: string;
  queued: true;
  source_url: string;
  source_type: string;
  intent: string;
  total_domains: number;
  total_listings: number;
  credits_remaining: number;
}

async function callParseFunction<T>(body: Record<string, string>, accessToken: string): Promise<T> {
  const apiUrl = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/parse-domains`;
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const errBody = await res.json();
      if (errBody?.error) message = errBody.error;
    } catch {
      // ignore parse error
    }
    throw new Error(message);
  }

  const data = await res.json();
  if (!data) {
    throw new Error("Unexpected response from domain parsing service");
  }
  return data as T;
}

export function previewDomainDirectory(url: string, accessToken: string, intent = ""): Promise<DirectoryPreview> {
  return callParseFunction<DirectoryPreview>({ action: "preview", url, source: url, intent }, accessToken);
}

export function extractDomainDirectory(
  previewId: string,
  accessToken: string,
): Promise<DomainParseQueueResponse> {
  return callParseFunction<DomainParseQueueResponse>({ action: "extract", preview_id: previewId }, accessToken);
}
