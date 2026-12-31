export interface DirectoryPreview {
  preview_id: string;
  directory_url: string;
  source_type: string;
  total_listings: number;
  pages_scanned?: number;
  intent: string;
  warnings?: string[];
}

export interface DirectoryPreviewProgress {
  status: "queued" | "running" | "paused";
  pages_processed: number;
  listings_found: number;
  pages_pending: number;
}

interface DirectoryPreviewJobResponse {
  job_id?: string;
  status: "queued" | "running" | "paused" | "completed" | "failed";
  pages_processed?: number;
  listings_found?: number;
  pages_pending?: number;
  preview?: DirectoryPreview;
  error?: string;
  code?: string;
  retryable?: boolean;
  upstream_status?: number | null;
  request_id?: string;
}

export interface ActiveDirectoryPreviewJob {
  job_id: string;
  source_url: string;
  status: "queued" | "running" | "paused";
  pages_processed: number;
  listings_found: number;
  pages_pending: number;
}

export interface DomainParseQueueResponse {
  run_id: string;
  queued: true;
  source_url: string;
  source_type: string;
  intent: string;
  total_domains: number;
  total_listings: number;
  pages_scanned?: number;
  credits_remaining: number;
}

export class DomainParseRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status: number | null,
    readonly code: string | null,
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = "DomainParseRequestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function callParseFunction<T>(
  body: Record<string, string>,
  accessToken: string,
  retryTransientGatewayFailure = false,
): Promise<T> {
  const configuredUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  if (!configuredUrl || !anonKey) {
    throw new DomainParseRequestError(
      "The domain parsing service is not configured for this deployment. Contact support.",
      false,
      null,
      "PARSER_CONFIGURATION_MISSING",
      null,
    );
  }
  let apiUrl: URL;
  try {
    const baseUrl = new URL(configuredUrl);
    if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("Unsupported protocol.");
    apiUrl = new URL("/functions/v1/parse-domains", baseUrl);
  } catch {
    throw new DomainParseRequestError(
      "The domain parsing service URL is invalid in this deployment.",
      false,
      null,
      "PARSER_CONFIGURATION_INVALID",
      null,
    );
  }
  const deadline = Date.now() + 55_000;
  const maxAttempts = retryTransientGatewayFailure ? 2 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DomainParseRequestError(
        "The parser request timed out. Retry the scan; previews do not charge credits.",
        true,
        null,
        "PARSER_REQUEST_TIMEOUT",
        null,
      );
    }
    const timeout = window.setTimeout(() => controller.abort(), remainingMs);
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          apikey: anonKey,
        },
        body: JSON.stringify(body),
      });
      const raw = await res.text();
      let payload: unknown = null;
      try {
        payload = raw ? JSON.parse(raw) as unknown : null;
      } catch {
        payload = null;
      }
      const data = isRecord(payload) ? payload : null;
      if (!res.ok) {
        const code = typeof data?.code === "string" ? data.code : null;
        const requestId = typeof data?.request_id === "string" ? data.request_id : res.headers.get("x-request-id");
        const retryable = typeof data?.retryable === "boolean" ? data.retryable : retryableStatus(res.status);
        const message = typeof data?.error === "string"
          ? data.error
          : res.status === 546
            ? "The parser gateway failed while contacting the service, even after an automatic retry. Retry the scan; previews do not charge credits."
            : retryable
              ? `The parser service is temporarily unavailable (HTTP ${res.status}). Retry the scan; previews do not charge credits.`
              : `The parser service rejected the scan (HTTP ${res.status}). Check the submitted URL and retry if appropriate.`;
        throw new DomainParseRequestError(message, retryable, res.status, code, requestId);
      }
      if (!data) {
        throw new DomainParseRequestError(
          "The parser service returned an unreadable response. Retry the scan; previews do not charge credits.",
          true,
          res.status,
          "INVALID_PARSER_RESPONSE",
          res.headers.get("x-request-id"),
        );
      }
      if (typeof data.error === "string") {
        throw new DomainParseRequestError(
          data.error,
          typeof data.retryable === "boolean" ? data.retryable : false,
          typeof data.upstream_status === "number" ? data.upstream_status : res.status,
          typeof data.code === "string" ? data.code : null,
          typeof data.request_id === "string" ? data.request_id : res.headers.get("x-request-id"),
        );
      }
      return data as T;
    } catch (error) {
      const normalizedError = error instanceof DomainParseRequestError
        ? error
        : new DomainParseRequestError(
          controller.signal.aborted
            ? "The parser request timed out. Retry the scan; previews do not charge credits."
            : "Could not reach the domain parsing service. Check the connection and retry; previews do not charge credits.",
          true,
          null,
          controller.signal.aborted ? "PARSER_REQUEST_TIMEOUT" : "PARSER_NETWORK_ERROR",
          null,
        );
      const isTransientGatewayFailure = normalizedError.status === 546 ||
        (normalizedError.retryable &&
          (normalizedError.status === null || [502, 503, 504].includes(normalizedError.status)));
      if (attempt < maxAttempts && isTransientGatewayFailure && deadline - Date.now() > 1000) {
        await new Promise((resolve) => window.setTimeout(resolve, 750));
        continue;
      }
      if (normalizedError.status === 546 && attempt === maxAttempts) {
        throw new DomainParseRequestError(
          "The parser gateway failed while contacting the service, even after an automatic retry. Retry the scan; previews do not charge credits.",
          true,
          normalizedError.status,
          normalizedError.code,
          normalizedError.requestId,
        );
      }
      throw normalizedError;
    } finally {
      window.clearTimeout(timeout);
    }
  }
  throw new DomainParseRequestError("The parser request failed.", true, null, "PARSER_REQUEST_FAILED", null);
}

export async function previewDomainDirectory(
  url: string,
  accessToken: string,
  intent = "",
  onProgress?: (progress: DirectoryPreviewProgress) => boolean | void,
  onJobId?: (jobId: string) => void,
): Promise<DirectoryPreview> {
  const started = Date.now();
  const clientRequestId = crypto.randomUUID();
  let job: DirectoryPreviewJobResponse;
  try {
    job = await callParseFunction<DirectoryPreviewJobResponse>(
      { action: "preview", url, source: url, intent, client_request_id: clientRequestId },
      accessToken,
      true,
    );
  } catch (error) {
    if (error instanceof DomainParseRequestError && !error.requestId) {
      const noFunctionRequestId = error.status === 546;
      throw new DomainParseRequestError(
        noFunctionRequestId
          ? "The parser gateway returned HTTP 546 without a function request ID. The parser function may be unavailable or not deployed to this Supabase project. Apply the parser migration and deploy the latest parse-domains function, then retry; previews do not charge credits."
          : error.message,
        error.retryable,
        error.status,
        noFunctionRequestId ? "PARSER_GATEWAY_NO_FUNCTION_RESPONSE" : error.code,
        clientRequestId,
      );
    }
    throw error;
  }
  if (!job.job_id) {
    throw new DomainParseRequestError(
      "The parser did not return a scan job ID. Retry the scan; previews do not charge credits.",
      true,
      null,
      "PREVIEW_JOB_ID_MISSING",
      null,
    );
  }
  onJobId?.(job.job_id);
  return waitForDirectoryPreviewJob(job.job_id, accessToken, onProgress, started);
}

async function waitForDirectoryPreviewJob(
  jobId: string,
  accessToken: string,
  onProgress?: (progress: DirectoryPreviewProgress) => boolean | void,
  started = Date.now(),
): Promise<DirectoryPreview> {
  const reportProgress = (progress: DirectoryPreviewJobResponse) => {
    if (progress.status === "queued" || progress.status === "running" || progress.status === "paused") {
      return onProgress?.({
        status: progress.status,
        pages_processed: progress.pages_processed ?? 0,
        listings_found: progress.listings_found ?? 0,
        pages_pending: progress.pages_pending ?? 0,
      });
    }
    return true;
  };

  while (Date.now() - started < 15 * 60_000) {
    await new Promise((resolve) => window.setTimeout(resolve, 1200));
    const progress = await callParseFunction<DirectoryPreviewJobResponse>(
      { action: "preview_status", job_id: jobId },
      accessToken,
      true,
    );
    if (reportProgress(progress) === false) {
      throw new DomainParseRequestError("The preview request was canceled.", false, null, "PREVIEW_CANCELLED", jobId);
    }
    if (progress.status === "failed") {
      throw new DomainParseRequestError(
        progress.error ?? "The directory scan failed. Retry the scan; previews do not charge credits.",
        progress.retryable ?? false,
        typeof progress.upstream_status === "number" ? progress.upstream_status : null,
        progress.code ?? "PREVIEW_SCAN_FAILED",
        progress.request_id ?? jobId,
      );
    }
    if (progress.status === "completed") {
      if (!progress.preview) {
        throw new DomainParseRequestError(
          "The parser completed without saving a preview. Retry the scan; previews do not charge credits.",
          true,
          null,
          "PREVIEW_RESULT_MISSING",
          jobId,
        );
      }
      return progress.preview;
    }
  }

  throw new DomainParseRequestError(
    "The directory scan is taking longer than expected. No credits were charged; retry the scan or contact support with the scan ID.",
    true,
    null,
    "PREVIEW_POLL_TIMEOUT",
    jobId,
  );
}

export async function controlDomainPreviewJob(
  jobId: string,
  action: "pause_preview" | "resume_preview",
  accessToken: string,
): Promise<void> {
  const data = await callParseFunction<{ success?: boolean; error?: string }>(
    { action, job_id: jobId },
    accessToken,
  );
  if (!data.success) throw new Error(data.error ?? "Could not update the directory scan.");
}

export async function getActiveDomainPreviewJob(accessToken: string): Promise<ActiveDirectoryPreviewJob | null> {
  const data = await callParseFunction<{ job?: ActiveDirectoryPreviewJob | null }>(
    { action: "active_preview" },
    accessToken,
  );
  return data.job ?? null;
}

export function resumeDomainPreviewJob(
  jobId: string,
  accessToken: string,
  onProgress?: (progress: DirectoryPreviewProgress) => boolean | void,
): Promise<DirectoryPreview> {
  return waitForDirectoryPreviewJob(jobId, accessToken, onProgress);
}

export async function controlDomainExtractionRun(
  runId: string,
  action: "pause_run" | "resume_run",
  accessToken: string,
): Promise<void> {
  const data = await callParseFunction<{ success?: boolean; error?: string }>(
    { action, run_id: runId },
    accessToken,
  );
  if (!data.success) throw new Error(data.error ?? "Could not update the directory extraction.");
}

export function extractDomainDirectory(
  previewId: string,
  accessToken: string,
): Promise<DomainParseQueueResponse> {
  return callParseFunction<DomainParseQueueResponse>({ action: "extract", preview_id: previewId }, accessToken);
}
