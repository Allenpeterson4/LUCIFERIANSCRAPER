export interface EmailFileParseResult {
  fileName: string;
  fileType: string;
  emails: string[];
  error: string | null;
}

interface EmailFileWorkerRequest {
  fileName: string;
  buffer: ArrayBuffer;
}

export function extractEmailAddresses(value: string): string[] {
  const matches = value.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  return [...new Set(matches.map((email) => email.trim().toLowerCase()).filter(Boolean))];
}

export function parseEmailFiles(files: File[]): Promise<EmailFileParseResult[]> {
  if (files.length === 0) return Promise.resolve([]);

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../workers/email-file-parser.worker.ts", import.meta.url), { type: "module" });
    const results: EmailFileParseResult[] = [];
    let nextFileIndex = 0;

    const finish = () => {
      worker.terminate();
      resolve(results);
    };

    const sendNextFile = async () => {
      const file = files[nextFileIndex++];
      if (!file) {
        finish();
        return;
      }
      try {
        const buffer = await file.arrayBuffer();
        const request: EmailFileWorkerRequest = { fileName: file.name, buffer };
        worker.postMessage(request, [buffer]);
      } catch {
        results.push({
          fileName: file.name,
          fileType: file.name.split(".").pop()?.toUpperCase() ?? "UNKNOWN",
          emails: [],
          error: `Could not read ${file.name}. The file may be corrupted or inaccessible.`,
        });
        void sendNextFile();
      }
    };

    worker.onmessage = (event: MessageEvent<EmailFileParseResult>) => {
      results.push(event.data);
      void sendNextFile();
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message || "The file parser stopped unexpectedly."));
    };

    void sendNextFile();
  });
}
