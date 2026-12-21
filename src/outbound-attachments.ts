// Files on a channel reply or a message-tool send. The OpenMail API accepts
// them as multipart `attachments` on the same POST as the body, 25 MB total.
//
// Files are loaded through OpenClaw's outbound media loader, never read from
// disk directly: it applies the agent's local roots, the host's file-type
// checks and SSRF rules for URLs. The host has already turned `MEDIA:` lines
// into `mediaUrl(s)` and left the ones it refused (code blocks, disallowed
// paths) as text, so this module must not parse them again.
import {
  buildOutboundMediaLoadOptions,
  extractOriginalFilename,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
import { loadWebMedia } from "openclaw/plugin-sdk/web-media";

/** Matches the API's total attachment cap (`schemas/send.ts`). */
export const OUTBOUND_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Body the API will accept when the reply is only a file. */
export const ATTACHMENT_ONLY_BODY = "See attached.";

export type OutboundAttachment = {
  filename: string;
  contentType: string;
  data: Buffer;
};

export type ReplyMediaPayload = {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: readonly string[];
};

export type OutboundMediaPolicy = {
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
};

/** Body plus every file the host put on the payload, once each, in host order. */
export function collectReplyMedia(payload: ReplyMediaPayload): { text: string; sources: string[] } {
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  const sources = [
    ...new Set(
      [payload.mediaUrl, ...(payload.mediaUrls ?? [])]
        .filter((source): source is string => typeof source === "string" && source.trim().length > 0)
        .map((source) => source.trim()),
    ),
  ];
  return { text, sources };
}

/** Loads every file before anything is sent, so a refused file fails the whole email. */
export async function loadOutboundAttachments(
  sources: readonly string[],
  policy: OutboundMediaPolicy & { maxBytes?: number } = {},
): Promise<OutboundAttachment[]> {
  const maxBytes = policy.maxBytes ?? OUTBOUND_ATTACHMENT_MAX_BYTES;
  const files: OutboundAttachment[] = [];
  let used = 0;
  for (const source of sources) {
    // Same as the SDK's loadOutboundMediaFromUrl, which ships without types in 2026.9.2.
    const media = await loadWebMedia(
      source,
      buildOutboundMediaLoadOptions({
        maxBytes,
        mediaAccess: policy.mediaAccess,
        mediaLocalRoots: policy.mediaLocalRoots,
        mediaReadFile: policy.mediaReadFile,
        optimizeImages: false,
      }),
    );
    used += media.buffer.length;
    if (used > maxBytes) {
      throw new Error(`OpenMail attachments are ${used} bytes; the limit is ${maxBytes} bytes total`);
    }
    files.push({
      // The host stages reply files as `name---<uuid>.ext`; mail shows the original name.
      filename: extractOriginalFilename(media.fileName ?? source),
      contentType: media.contentType ?? "application/octet-stream",
      data: media.buffer,
    });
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
