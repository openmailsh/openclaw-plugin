// Minimal OpenMail REST client. Only what the channel needs: inbox lookup,
// in-thread replies, attachment text. Everything else stays in the CLI.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

// Lets the API attribute usage to this plugin (`api_keys.lastClient`,
// `inboxes.createdVia`). Keep both in sync with `lib/api-client.ts` in the API.
export const CLIENT_HEADERS: Readonly<Record<string, string>> = {
  "X-OpenMail-Client": "openclaw",
  "User-Agent": `openmail-openclaw/${version}`,
};

export type OpenMailInbox = {
  id: string;
  address: string;
  podId?: string | null;
  name?: string | null;
  displayName?: string | null;
};

export type OpenMailPod = {
  id: string;
  clientId?: string | null;
  name?: string | null;
  isDefault?: boolean;
};

export type OpenMailAttachment = {
  id?: string | null;
  filename: string;
  contentType?: string | null;
  sizeBytes?: number | null;
  url?: string | null;
  /** Server-side text extraction (PDF, docx, csv...). Absent for binary media. */
  parsedText?: string | null;
};

export function attachmentLabel(att: OpenMailAttachment): string {
  return att.id ? `${att.filename} [id=${att.id}]` : att.filename;
}

export type OpenMailMessage = {
  id: string;
  threadId: string;
  inboxId?: string;
  direction?: "inbound" | "outbound";
  fromAddr?: string | null;
  toAddr?: string | null;
  toRecipients?: string[];
  headerTo?: string | null;
  deliveryRole?: string | null;
  subject?: string | null;
  bodyText?: string | null;
  attachments?: OpenMailAttachment[];
  createdAt?: string;
  /** Server-side inbound classification; null on messages older than the classifier. */
  category?: OpenMailCategory | null;
  autoReplyable?: boolean | null;
  verdict?: OpenMailVerdict | null;
};

export type OpenMailCategory = "personal" | "automated" | "marketing" | "bounce" | "spam" | "malicious";
export type OpenMailVerdict = "clean" | "spam" | "malicious";

export type SendResult = {
  id?: string;
  messageId?: string;
  threadId?: string;
  [key: string]: unknown;
};

export type SendAttachment = {
  filename: string;
  contentType: string;
  data: Buffer;
};

export class OpenMailApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export class AttachmentTooLargeError extends Error {
  constructor(
    readonly filename: string,
    readonly bytes: number,
    readonly maxBytes: number,
  ) {
    super(`Attachment ${filename} (${bytes} bytes) exceeds the ${maxBytes} byte media budget`);
  }
}

export class OpenMailApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  async getInbox(inboxId: string): Promise<OpenMailInbox> {
    const data = (await this.request("GET", `/v1/inboxes/${encodeURIComponent(inboxId)}`)) as
      | { inbox?: OpenMailInbox }
      | OpenMailInbox;
    return "inbox" in data && data.inbox ? data.inbox : (data as OpenMailInbox);
  }

  /** Inboxes visible to this key. Inbox-scoped keys return exactly one. */
  async listInboxes(): Promise<OpenMailInbox[]> {
    const data = (await this.request("GET", "/v1/inboxes?limit=50")) as {
      data?: OpenMailInbox[];
      inboxes?: OpenMailInbox[];
    };
    return data.data ?? data.inboxes ?? [];
  }

  async createInbox(params: { displayName?: string; mailboxName?: string }): Promise<OpenMailInbox> {
    const body: Record<string, string> = {};
    if (params.displayName) body.displayName = params.displayName;
    if (params.mailboxName) body.mailboxName = params.mailboxName;
    return (await this.request("POST", "/v1/inboxes", body)) as OpenMailInbox;
  }

  /**
   * Mint an inbox-scoped key. Returns null when the calling key is itself
   * inbox-scoped (403: such keys cannot mint), which tells the caller the key
   * it already holds is the narrowest possible one.
   */
  async mintInboxKey(inboxId: string, name: string): Promise<{ id: string; token: string } | null> {
    try {
      const key = (await this.request(
        "POST",
        `/v1/inboxes/${encodeURIComponent(inboxId)}/api-keys`,
        { name },
      )) as { id: string; token?: string };
      if (!key.token) throw new Error("OpenMail did not return the key token");
      return { id: key.id, token: key.token };
    } catch (err) {
      if (err instanceof OpenMailApiError && err.status === 403) return null;
      throw err;
    }
  }

  /**
   * Pods visible to this key. Account-wide keys see all; a pod-scoped key sees
   * exactly its own pod, which is how we learn a key's pod (there is no whoami).
   */
  async listPods(): Promise<OpenMailPod[]> {
    const data = (await this.request("GET", "/v1/pods?limit=100")) as { data?: OpenMailPod[] };
    return data.data ?? [];
  }

  /** `id` may be the pod id or its clientId. */
  async getPod(id: string): Promise<OpenMailPod> {
    return (await this.request("GET", `/v1/pods/${encodeURIComponent(id)}`)) as OpenMailPod;
  }

  /**
   * Mint a pod-scoped key. Only account-wide keys may; a pod or inbox key gets
   * 403, returned as null so the caller knows the key it holds is already as
   * narrow as (or narrower than) the pod.
   */
  async mintPodKey(podId: string, name: string): Promise<{ id: string; token: string } | null> {
    try {
      const key = (await this.request("POST", `/v1/pods/${encodeURIComponent(podId)}/api-keys`, {
        name,
      })) as { id: string; token?: string };
      if (!key.token) throw new Error("OpenMail did not return the key token");
      return { id: key.id, token: key.token };
    } catch (err) {
      if (err instanceof OpenMailApiError && err.status === 403) return null;
      throw err;
    }
  }

  async revokeInboxKey(inboxId: string, keyId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/v1/inboxes/${encodeURIComponent(inboxId)}/api-keys/${encodeURIComponent(keyId)}`,
    );
  }

  /**
   * Which inbox does this key drive? An inbox-scoped key answers by itself;
   * a broader key works when it sees exactly one inbox, or none (we create
   * one). Several inboxes is ambiguous and the caller must pick.
   */
  async resolveInbox(create: { displayName?: string; mailboxName?: string }): Promise<
    | { kind: "resolved"; inbox: OpenMailInbox; created: boolean }
    | { kind: "ambiguous"; inboxes: OpenMailInbox[] }
  > {
    const inboxes = await this.listInboxes();
    if (inboxes.length === 1) return { kind: "resolved", inbox: inboxes[0], created: false };
    if (inboxes.length === 0) {
      return { kind: "resolved", inbox: await this.createInbox(create), created: true };
    }
    return { kind: "ambiguous", inboxes };
  }

  /** One page, oldest first. Scoped keys only see their own inbox. */
  async threadPage(threadId: string, options: { before?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.before) query.set("before", options.before);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const path = `/v1/threads/${encodeURIComponent(threadId)}/messages`;
    const data = (await this.request(
      "GET", query.size ? `${path}?${query}` : path,
    )) as { inboxId?: string; data?: OpenMailMessage[]; messages?: OpenMailMessage[]; hasMore?: boolean };
    const messages = data.data ?? data.messages ?? [];
    return { messages, inboxId: data.inboxId ?? messages[0]?.inboxId, hasMore: data.hasMore === true };
  }

  /**
   * Authoritative copy of one message, fetched through the thread it claims
   * to belong to. Null when the thread is not visible to this key or does not
   * contain the message — i.e. the (messageId, threadId) pair was not issued
   * by OpenMail for this inbox.
   */
  async findMessage(threadId: string, messageId: string): Promise<OpenMailMessage | null> {
    try {
      const seen = new Set<string>();
      let before: string | undefined;
      for (;;) {
        const { messages, hasMore } = await this.threadPage(threadId, { before });
        const message = messages.find(m => m.id === messageId);
        if (message) return message;
        if (!hasMore) return null;
        before = messages[0]?.id;
        if (!before || seen.has(before)) throw new Error("Cannot continue reading older thread messages");
        seen.add(before);
      }
    } catch (err) {
      if (err instanceof OpenMailApiError && (err.status === 404 || err.status === 403)) return null;
      throw err;
    }
  }

  /** Raw attachment bytes; `maxBytes` aborts the download once exceeded. */
  async downloadAttachment(
    messageId: string,
    filename: string,
    maxBytes: number,
    attachmentId?: string | null,
  ): Promise<{ buffer: Buffer; contentType: string | undefined }> {
    const selector = attachmentId || filename;
    const response = await fetch(
      `${this.baseUrl}/v1/attachments/${encodeURIComponent(messageId)}/${encodeURIComponent(selector)}`,
      { headers: { ...CLIENT_HEADERS, Authorization: `Bearer ${this.apiKey}` } },
    );
    if (!response.ok) {
      throw new OpenMailApiError(
        `OpenMail API ${response.status}: attachment download failed`,
        response.status,
        await response.text().catch(() => ""),
      );
    }
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new AttachmentTooLargeError(filename, declared, maxBytes);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (!reader) return { buffer: Buffer.alloc(0), contentType: undefined };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AttachmentTooLargeError(filename, total, maxBytes);
      }
      chunks.push(value);
    }
    return {
      buffer: Buffer.concat(chunks),
      contentType: response.headers.get("content-type")?.split(";")[0].trim() || undefined,
    };
  }

  /**
   * Reply in an existing thread. The API derives "Re: <subject>" from the
   * thread, so no subject is sent. `to` is the original sender. Files go on
   * the same message as multipart `attachments`.
   */
  async sendReply(params: {
    inboxId: string;
    to: string;
    threadId: string;
    body: string;
    subject?: string;
    attachments?: SendAttachment[];
  }): Promise<SendResult> {
    return this.sendMessage(params.inboxId, {
      to: params.to,
      body: params.body,
      threadId: params.threadId,
      subject: params.subject,
      attachments: params.attachments,
    });
  }

  async sendNew(params: {
    inboxId: string;
    to: string;
    subject: string;
    body: string;
    attachments?: SendAttachment[];
  }): Promise<SendResult> {
    return this.sendMessage(params.inboxId, params);
  }

  private async sendMessage(
    inboxId: string,
    params: {
      to: string;
      body: string;
      threadId?: string;
      subject?: string;
      attachments?: SendAttachment[];
    },
  ): Promise<SendResult> {
    const attachments = params.attachments ?? [];
    const idempotency = { "Idempotency-Key": randomUUID() };
    const path = `/v1/inboxes/${encodeURIComponent(inboxId)}/send`;
    if (attachments.length === 0) {
      const payload: Record<string, unknown> = { to: params.to, body: params.body };
      if (params.threadId) payload.threadId = params.threadId;
      if (params.subject) payload.subject = params.subject;
      return (await this.request("POST", path, payload, idempotency)) as SendResult;
    }
    const form = new FormData();
    form.append("to", params.to);
    form.append("body", params.body);
    if (params.threadId) form.append("threadId", params.threadId);
    if (params.subject) form.append("subject", params.subject);
    for (const file of attachments) {
      form.append(
        "attachments",
        new Blob([new Uint8Array(file.data)], { type: file.contentType }),
        file.filename,
      );
    }
    // No Content-Type: fetch sets the multipart boundary.
    return (await this.request("POST", path, form, idempotency)) as SendResult;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<unknown> {
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...CLIENT_HEADERS,
        Authorization: `Bearer ${this.apiKey}`,
        ...(form ? {} : { "Content-Type": "application/json" }),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
    });
    const text = await response.text();
    const parsed = tryParseJson(text);
    if (!response.ok) {
      const detail =
        parsed && typeof parsed === "object" && "message" in parsed
          ? String((parsed as { message: unknown }).message)
          : text.slice(0, 200);
      throw new OpenMailApiError(
        `OpenMail API ${response.status}: ${detail}`,
        response.status,
        parsed ?? text,
      );
    }
    return parsed ?? text;
  }
}

function tryParseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
