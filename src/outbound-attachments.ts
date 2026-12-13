// Files on a channel reply or a message-tool send. The OpenMail API accepts
// them as multipart `attachments` on the same POST as the body, 25 MB total.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Matches the API's total attachment cap (`schemas/send.ts`). */
export const OUTBOUND_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Body the API will accept when the reply is only a file. */
export const ATTACHMENT_ONLY_BODY = "See attached.";

export type OutboundAttachment = {
  filename: string;
  contentType: string;
  data: Buffer;
};

const CONTENT_TYPES: Record<string, string> = {
  csv: "text/csv",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/i;

export type ReplyMediaPayload = {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: readonly string[];
};

/**
 * Body plus every file the host staged (`mediaUrl` / `mediaUrls`) and any
 * `MEDIA:` line the host left in the text. Those lines are not part of the
 * email. Sources are de-duplicated; order is the host list, then the lines.
 */
export function collectReplyMedia(payload: ReplyMediaPayload): { text: string; sources: string[] } {
  const raw = typeof payload.text === "string" ? payload.text : "";
  const fromHost = [payload.mediaUrl, ...(payload.mediaUrls ?? [])].filter(
    (source): source is string => typeof source === "string" && source.trim().length > 0,
  );
  const fromText: string[] = [];
  const kept: string[] = [];
  for (const line of raw.split("\n")) {
    const match = MEDIA_LINE.exec(line);
    if (!match) {
      kept.push(line);
      continue;
    }
    let value = match[1].trim();
    if (value.startsWith("<") && value.endsWith(">") && value.length > 2) {
      value = value.slice(1, -1).trim();
    }
    if (value) fromText.push(value);
  }
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const source of [...fromHost, ...fromText]) {
    const key = sourceKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source.trim());
  }
  return { text: kept.join("\n").trim(), sources };
}

export async function loadOutboundAttachments(
  sources: readonly string[],
  options: { readFile?: (filePath: string) => Promise<Buffer>; maxBytes?: number } = {},
): Promise<OutboundAttachment[]> {
  const maxBytes = options.maxBytes ?? OUTBOUND_ATTACHMENT_MAX_BYTES;
  const files: OutboundAttachment[] = [];
  let used = 0;
  for (const source of sources) {
    const file = await loadOne(source, options.readFile, maxBytes);
    used += file.data.length;
    if (used > maxBytes) {
      throw new Error(`OpenMail attachments are ${used} bytes; the limit is ${maxBytes} bytes total`);
    }
    files.push(file);
  }
  return files;
}

/** Text the API will accept. A file with no caption still needs a body. */
export function replyBody(text: string, attachmentCount: number): string {
  const trimmed = text.trim();
  if (trimmed) return trimmed;
  if (attachmentCount > 0) return ATTACHMENT_ONLY_BODY;
  return "";
}

function sourceKey(source: string): string {
  return (toLocalPath(source) ?? source).trim();
}

function toLocalPath(source: string): string | undefined {
  const trimmed = source.trim();
  if (trimmed.toLowerCase().startsWith("file:")) {
    try {
      const filePath = fileURLToPath(trimmed);
      return path.isAbsolute(filePath) ? filePath : undefined;
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : undefined;
}

function filenameFromSource(source: string): string {
  const local = toLocalPath(source) ?? source;
  const base = path.basename(local).replace(/[\p{Cc}<>:"|?*]+/gu, "").trim();
  return (base || "attachment").slice(0, 200);
}

function contentTypeFor(filename: string): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

async function loadOne(
  source: string,
  readFileFn: ((filePath: string) => Promise<Buffer>) | undefined,
  maxBytes: number,
): Promise<OutboundAttachment> {
  const filename = filenameFromSource(source);
  let data: Buffer;
  if (readFileFn) {
    // The host reader already enforced its roots. Don't fall back to raw fs
    // when it refuses a path.
    data = Buffer.from(await readFileFn(source));
  } else {
    const local = toLocalPath(source);
    if (!local) {
      throw new Error(
        `OpenMail could not attach ${source}: pass a local file path (HTTP URLs are not fetched)`,
      );
    }
    let size = 0;
    try {
      size = (await stat(local)).size;
    } catch (err) {
      throw new Error(`OpenMail could not attach ${filename}: ${errorMessage(err)}`, { cause: err });
    }
    if (size > maxBytes) {
      throw new Error(`OpenMail attachment ${filename} is ${size} bytes; the limit is ${maxBytes} bytes total`);
    }
    try {
      data = await readFile(local);
    } catch (err) {
      throw new Error(`OpenMail could not attach ${filename}: ${errorMessage(err)}`, { cause: err });
    }
  }
  return { filename, contentType: contentTypeFor(filename), data };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
