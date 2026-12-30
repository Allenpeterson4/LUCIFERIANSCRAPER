/// <reference lib="webworker" />

import type { MsDocBlock } from "@file-viewer/doc";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

interface EmailFileWorkerRequest {
  fileName: string;
  buffer: ArrayBuffer;
}

interface EmailFileParseResult {
  fileName: string;
  fileType: string;
  emails: string[];
  error: string | null;
}

const supportedExtensions = new Set([
  "csv", "tsv", "xlsx", "xls", "ods", "pdf", "docx", "doc", "rtf", "txt", "json", "xml", "vcf",
]);
const emailPattern = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function extractEmailAddresses(value: string): string[] {
  const matches = value.match(emailPattern) ?? [];
  return [...new Set(matches.map((email) => email.trim().toLowerCase()).filter(Boolean))];
}

function extractRtfText(value: string): string {
  return value
    .replace(/\\'([0-9a-f]{2})/gi, (_match, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)))
    .replace(/\\u(-?\d+)\??/g, (_match, code: string) => String.fromCharCode((Number(code) + 65536) % 65536))
    .replace(/\\(?:par[d]?|line)\b ?/gi, "\n")
    .replace(/\\tab\b ?/gi, "\t")
    .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
    .replace(/\\([{}\\])/g, "$1")
    .replace(/[{}]/g, " ");
}

function decodeText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer);
  return new TextDecoder().decode(buffer);
}

function collectSpreadsheetText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(collectSpreadsheetText).join("\n");
  if (typeof value !== "object" || value === null) return "";

  const record = value as Record<string, unknown>;
  const cellFields = ["v", "w", "f", "h", "r", "Target"];
  const cellText = cellFields.flatMap((field) => {
    const fieldValue = record[field];
    return typeof fieldValue === "string" || typeof fieldValue === "number" ? [String(fieldValue)] : [];
  });
  const hyperlink = record.l;
  if (typeof hyperlink === "object" && hyperlink !== null && "Target" in hyperlink && typeof hyperlink.Target === "string") {
    cellText.push(hyperlink.Target);
  }
  if (cellText.length > 0) return cellText.join(" ");

  return Object.entries(record)
    .filter(([key]) => !key.startsWith("!"))
    .map(([, child]) => collectSpreadsheetText(child))
    .join("\n");
}

function getDocBlockText(block: MsDocBlock): string {
  if (block.type === "paragraph") {
    return [block.text, ...block.inlines.flatMap((inline) => "href" in inline && inline.href ? [inline.href] : [])].join(" ");
  }
  if (block.type === "table") {
    return block.rows.flatMap((row) => row.cells.flatMap((cell) => [
      ...cell.paragraphs.map((paragraph) => paragraph.text),
      ...(cell.blocks ?? []).map(getDocBlockText),
    ])).join("\n");
  }
  return "";
}

async function readFileText(fileName: string, buffer: ArrayBuffer): Promise<string> {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (["csv", "tsv", "txt", "json", "xml", "vcf"].includes(extension)) {
    return decodeText(buffer);
  }

  if (["xlsx", "xls", "ods"].includes(extension)) {
    const XLSX = await import("@stackline/xlsx");
    const workbook = XLSX.read(buffer, { type: "array", dense: true });
    return workbook.SheetNames.map((sheetName) => {
      const worksheet = workbook.Sheets[sheetName];
      return `${XLSX.utils.sheet_to_csv(worksheet)}\n${collectSpreadsheetText(worksheet)}`;
    }).join("\n");
  }

  if (extension === "pdf") {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false });
    try {
      const document = await loadingTask.promise;
      const pages: string[] = [];
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        const page = await document.getPage(pageNumber);
        const [content, annotations] = await Promise.all([page.getTextContent(), page.getAnnotations()]);
        const pageText = content.items.flatMap((item) => "str" in item ? [item.str] : []).join(" ");
        const links = annotations.flatMap((annotation) => {
          if (typeof annotation.url === "string") return [annotation.url];
          if (annotation.url instanceof URL) return [annotation.url.href];
          return [];
        });
        pages.push([pageText, ...links].join("\n"));
      }
      return pages.join("\n");
    } finally {
      await loadingTask.destroy();
    }
  }

  if (extension === "docx") {
    const mammothModule = await import("mammoth");
    const mammoth = mammothModule.default ?? mammothModule;
    const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
    return result.value;
  }

  if (extension === "doc") {
    const { parseMsDoc } = await import("@file-viewer/doc");
    const document = parseMsDoc(buffer);
    const blockText = document.blocks.map(getDocBlockText);
    const headerFooterText = document.headerFooters?.stories.flatMap((story) => story.map(getDocBlockText)) ?? [];
    return [...blockText, ...headerFooterText].join("\n");
  }

  if (extension === "rtf") return extractRtfText(decodeText(buffer));
  throw new Error("This file format is not supported.");
}

function getFileError(error: unknown, fileName: string): string {
  const message = error instanceof Error ? error.message : "";
  if (/password|encrypt/i.test(message)) {
    return `${fileName} is password-protected. Remove the password and upload it again.`;
  }
  return `${fileName} could not be read. The file may be corrupted or password-protected.`;
}

self.addEventListener("message", (event: MessageEvent<EmailFileWorkerRequest>) => {
  const { fileName, buffer } = event.data;
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  const fileType = extension.toUpperCase() || "UNKNOWN";
  void (async () => {
    let result: EmailFileParseResult;
    if (!supportedExtensions.has(extension)) {
      result = { fileName, fileType, emails: [], error: `${fileName} has an unsupported file type.` };
    } else {
      try {
        const text = await readFileText(fileName, buffer);
        const emails = extractEmailAddresses(text);
        result = emails.length > 0
          ? { fileName, fileType, emails, error: null }
          : { fileName, fileType, emails: [], error: `No email addresses were detected in ${fileName}.` };
      } catch (error) {
        result = { fileName, fileType, emails: [], error: getFileError(error, fileName) };
      }
    }
    self.postMessage(result);
  })();
});
