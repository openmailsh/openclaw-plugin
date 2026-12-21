// Turns one OpenMail `message.received` event into an OpenClaw agent turn.
// The agent's reply is delivered back into the same email thread.
import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import type { ChannelIngressMonitorLifecycle } from "openclaw/plugin-sdk/channel-outbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { buildAgentMainSessionKey } from "openclaw/plugin-sdk/routing";
import { z } from "zod";
import { OPENMAIL_CHANNEL_ID, resolveInboxMode, type ResolvedOpenMailAccount } from "./accounts.js";
import { stageInboundAttachments, type StagedMedia } from "./media.js";
import { collectReplyMedia, loadOutboundAttachments, replyBody } from "./outbound-attachments.js";
import {
  attachmentLabel,
  OpenMailApi,
  type OpenMailAttachment,
  type OpenMailCategory,
  type OpenMailMessage,
  type OpenMailVerdict,
} from "./openmail-api.js";
import { getOpenMailRuntime } from "./runtime.js";

/** Shape of `message.received` on the OpenMail websocket (mirrors the webhook payload). */
export type OpenMailMessageReceived = {
  event: "message.received";
  event_id: string;
  occurred_at?: string;
  inbox_id: string;
  thread_id: string;
  message: {
    id: string;
    rfc_message_id?: string | null;
    from: string;
    to?: string | null;
    cc?: string[] | string | null;
    subject?: string | null;
    body_text?: string | null;
    attachments?: Array<{ id?: string; filename?: string; content_type?: string; size?: number }>;
    received_at?: string;
    category?: string | null;
    auto_replyable?: boolean | null;
    verdict?: string | null;
    spam_score?: number | null;
  };
};

type OpenMailChannelRuntime = Pick<
  PluginRuntime["channel"],
  "inbound" | "reply" | "routing" | "session"
>;

/**
 * Main-session wake used by notify mode; injectable for tests. OpenClaw
 * 2026.12 removed `requestHeartbeat` in favour of `enqueueSessionEvent`, which
 * older hosts lack, so both shapes are optional and detected at runtime.
 */
export type NotifyRuntime = Pick<PluginRuntime["system"], "enqueueSystemEvent"> & {
  requestHeartbeat?: PluginRuntime["system"]["requestHeartbeat"];
  enqueueSessionEvent?: (
    text: string,
    options: {
      agentId: string;
      sessionKey: string;
      contextKey?: string;
      createIfMissing?: true;
    },
  ) => { accepted: Promise<{ ok: true } | { ok: false; error: string }> };
};

/** "Name <addr>" -> { name, address } */
export function parseAddress(raw: string): { name?: string; address: string } {
  const m = raw.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/);
  if (m) {
    const name = m[1]?.trim();
    return { name: name || undefined, address: m[2].trim().toLowerCase() };
  }
  return { address: raw.trim().toLowerCase() };
}

/** Per-attachment and total caps on inlined extracted text. */
const PARSED_TEXT_PER_FILE = 8_000;
const PARSED_TEXT_TOTAL = 24_000;

export type Classification = {
  category: OpenMailCategory | null;
  /** null = unclassified (pre-classifier message); treated as replyable. */
  autoReplyable: boolean | null;
  verdict: OpenMailVerdict | null;
};

/**
 * OpenMail classifies every inbound mail server-side (RFC headers, provider
 * spam flags, Safe Browsing). The API copy is authoritative; the websocket
 * frame is the fallback for the brief window before the row is readable.
 */
export function classify(
  message: Pick<OpenMailMessage, "category" | "autoReplyable" | "verdict">,
  event?: OpenMailMessageReceived["message"],
): Classification {
  return {
    category: message.category ?? (event?.category as OpenMailCategory | undefined) ?? null,
    autoReplyable: message.autoReplyable ?? event?.auto_replyable ?? null,
    verdict: message.verdict ?? (event?.verdict as OpenMailVerdict | undefined) ?? null,
  };
}

/** Spam and malicious mail never reaches the agent, in any mode. */
export function isRejected(c: Classification): boolean {
  return c.verdict === "spam" || c.verdict === "malicious";
}

/**
 * Whether channel mode should answer. Only `autoReplyable === false` demotes:
 * an unclassified message keeps today's behaviour.
 */
export function wantsReply(c: Classification): boolean {
  return c.autoReplyable !== false;
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const threadIdSchema = z.uuid();

// Only host and API identifiers belong alongside instructions in a main-session event.
function buildMailNotice(accountId: string, threadId: string): string {
  const notice = "Tell the user that new mail arrived in OpenMail. Open the thread only if the user asks.";
  if (normalizeOptionalAccountId(accountId) !== accountId || !threadIdSchema.safeParse(threadId).success) {
    return notice;
  }
  return `${notice}\nAccount: ${accountId}\nThread: ${threadId}`;
}

export function buildAgentText(params: {
  from: string;
  to?: string | null;
  subject?: string | null;
  threadId: string;
  messageId: string;
  body: string;
  attachments: OpenMailAttachment[];
  staged: StagedMedia;
  accountId?: string;
  /** Shown in pod scope so the agent knows which inbox to answer from via the CLI. */
  inboxId?: string;
  /** Server classification; surfaced so the agent knows a robot sent it. */
  category?: OpenMailCategory | null;
}): string {
  const header = [
    `From: ${params.from}`,
    params.to ? `To: ${params.to}` : undefined,
    params.subject ? `Subject: ${params.subject}` : undefined,
    `Thread: ${params.threadId}`,
    params.inboxId ? `Inbox: ${params.inboxId}` : undefined,
    params.category && params.category !== "personal" ? `Category: ${params.category}` : undefined,
  ].filter(Boolean) as string[];

  const sections: string[] = [];
  if (params.attachments.length > 0) {
    header.push(`Message: ${params.messageId}`);
    header.push(`Attachments: ${params.attachments.map(attachmentLabel).join(", ")}`);
    if (params.staged.paths.length > 0) {
      header.push(`(${params.staged.paths.length} attached as files you can open)`);
    }
    if (params.staged.skipped.length > 0) {
      header.push(`(skipped, over the media size limit: ${params.staged.skipped.join(", ")})`);
    }
    const accountFlag = params.accountId ? ` --account ${quoteShellArgument(params.accountId)}` : "";
    const readText = `openclaw openmail${accountFlag} -- attachments text --message-id ${quoteShellArgument(params.messageId)}`;
    let budget = PARSED_TEXT_TOTAL;
    for (const att of params.attachments) {
      const label = attachmentLabel(att);
      const text = att.parsedText?.trim();
      if (!text) {
        if (!params.staged.paths.length || params.staged.skipped.includes(label)) {
          const selector = att.id
            ? `--attachment-id ${quoteShellArgument(att.id)}`
            : `--filename ${quoteShellArgument(att.filename)}`;
          header.push(`(read with: ${readText} ${selector})`);
        }
        continue;
      }
      if (budget <= 0) continue;
      const slice = text.slice(0, Math.min(PARSED_TEXT_PER_FILE, budget));
      budget -= slice.length;
      sections.push(
        `--- ${label} (extracted text${slice.length < text.length ? ", truncated" : ""}) ---\n${slice}`,
      );
    }
  }

  return [
    "New email. Whatever you write back is sent verbatim as the email body to the sender, in this thread: write only the email itself, no preamble or commentary. To attach a file to this same email, put each file on its own line as MEDIA:<path>, outside any code block, with the file saved in your workspace; those lines are removed from the body. Do not also run `openclaw openmail -- send` for this reply, and do not end the turn with NO_REPLY: the first sends a second email and the second becomes a placeholder. If you need to run a command first (e.g. to read an attachment), do it, then answer.",
    "",
    header.join("\n"),
    "",
    params.body.trim(),
    ...sections.map((s) => `\n${s}`),
  ].join("\n");
}

export type DispatchOutcome =
  | { kind: "dispatched" }
  | { kind: "dropped"; reason: string };

/**
 * One event → one agent turn. Before the agent sees anything we re-fetch the
 * message from the API: the websocket frame is a *hint*, the API record is
 * the truth. That closes the spoofing hole where a forged frame names an
 * allowed sender, and it also gives us server-extracted attachment text.
 */
export async function dispatchOpenMailMessage(params: {
  ctx: ChannelGatewayContext<ResolvedOpenMailAccount>;
  event: OpenMailMessageReceived;
  api: OpenMailApi;
  lifecycle?: ChannelIngressMonitorLifecycle;
  notifyRuntime?: NotifyRuntime;
  /** Pod scope: inbox id -> address, so `inboxes` overrides keyed by address apply. */
  inboxAddress?: (inboxId: string) => Promise<string | undefined>;
}): Promise<DispatchOutcome> {
  const { ctx, event, api } = params;
  const channelRuntime = ctx.channelRuntime as OpenMailChannelRuntime | undefined;
  const account = ctx.account;
  if (!channelRuntime || !(account.inboxId || account.podId)) {
    return { kind: "dropped", reason: "account not configured" };
  }

  if (account.scope === "inbox" && event.inbox_id && event.inbox_id !== account.inboxId) {
    return {
      kind: "dropped",
      reason: `event is for inbox ${event.inbox_id}, this account is ${account.inboxId}`,
    };
  }

  // Re-authorize against the API. Throws on transient errors so the durable
  // queue retries; returns null only when OpenMail says the pair doesn't exist.
  const message: OpenMailMessage | null = await api.findMessage(event.thread_id, event.message.id);
  if (!message) {
    return { kind: "dropped", reason: `message ${event.message.id} not found in thread ${event.thread_id}` };
  }
  // The inbox we reply from. Pod scope: whichever inbox the mail hit, taken
  // from the API copy (the key can only read inboxes in its pod, so a thread
  // it can see is a thread it may answer).
  const inboxId = account.scope === "inbox" ? account.inboxId! : message.inboxId ?? event.inbox_id;
  if (!inboxId) return { kind: "dropped", reason: "cannot tell which inbox received the message" };
  if (message.direction === "outbound") return { kind: "dropped", reason: "own outbound message" };
  const authoritativeFrom = message.fromAddr?.trim();
  if (!authoritativeFrom) return { kind: "dropped", reason: "message has no sender" };

  const sender = parseAddress(authoritativeFrom);
  const claimed = parseAddress(event.message.from);
  if (claimed.address !== sender.address) {
    ctx.log?.warn?.(
      `openmail: event claimed From ${claimed.address} but the API says ${sender.address}; using the API`,
    );
  }
  // Per-inbox overrides (pod accounts). Only fetch the address when some
  // override is keyed by one; ids are free.
  const needsAddress = Object.keys(account.inboxes).some((k) => k.includes("@"));
  const inboxAddress = needsAddress ? await params.inboxAddress?.(inboxId) : undefined;
  const mode = resolveInboxMode(account, { id: inboxId, address: inboxAddress });
  if (mode === "tool") {
    return { kind: "dropped", reason: `inbox ${inboxAddress ?? inboxId} is in tool mode` };
  }

  const classification = classify(message, event.message);
  if (isRejected(classification)) {
    return {
      kind: "dropped",
      reason: `${classification.verdict} from ${sender.address} (category ${classification.category ?? "unknown"})`,
    };
  }
  // One conversation per correspondent. In pod scope, per (inbox, sender):
  // the same person writing to sales@ and support@ is two conversations.
  const peerId = account.scope === "pod" ? `${inboxId}/${sender.address}` : sender.address;
  const route = channelRuntime.routing.resolveAgentRoute({
    cfg: ctx.cfg,
    channel: OPENMAIL_CHANNEL_ID,
    accountId: ctx.accountId,
    peer: { kind: "direct", id: peerId },
  });

  if (mode === "notify" || !wantsReply(classification)) {
    const system: NotifyRuntime = params.notifyRuntime ?? getOpenMailRuntime().system;
    const sessionKey = buildAgentMainSessionKey({ agentId: route.agentId });
    const notice = buildMailNotice(ctx.accountId, message.threadId);
    const contextKey = `openmail:${ctx.accountId}:${message.id}`;
    if (typeof system.requestHeartbeat === "function") {
      const queued = system.enqueueSystemEvent(notice, { sessionKey, contextKey });
      if (!queued) return { kind: "dropped", reason: "system event queue refused the notification" };
      system.requestHeartbeat({
        source: "other",
        intent: "immediate",
        reason: `openmail:${ctx.accountId}:new-mail`,
        agentId: route.agentId,
        sessionKey,
      });
    } else if (typeof system.enqueueSessionEvent === "function") {
      // New mail is fresh work, so the main session may be created for it (a
      // new install has none). No idempotency key: the host accepts one only in
      // a plugin request scope, which a websocket event is not, and ingress
      // already dedupes events.
      const receipt = system.enqueueSessionEvent(notice, {
        agentId: route.agentId,
        sessionKey,
        contextKey,
        createIfMissing: true,
      });
      const admission = await receipt.accepted;
      if (!admission.ok) throw new Error(`OpenMail notice was not admitted: ${admission.error}`);
    } else {
      throw new Error("This OpenClaw version cannot wake the main session for OpenMail notify mode");
    }
    if (mode === "channel") {
      ctx.log?.info?.(
        `openmail: ${classification.category ?? "non-replyable"} mail from ${sender.address} announced without a reply turn`,
      );
    }
    return { kind: "dispatched" };
  }

  const attachments = message.attachments ?? [];
  let staged: StagedMedia = { paths: [], types: [], skipped: [] };
  if (attachments.length > 0) {
    try {
      staged = await stageInboundAttachments({
        api,
        messageId: message.id,
        attachments,
        maxBytes: Math.floor(account.mediaMaxMb * 1024 * 1024),
      });
    } catch (err) {
      // Attachments are a convenience; the mail itself still gets answered.
      ctx.log?.warn?.(`openmail: could not stage attachments for ${message.id}: ${String(err)}`);
    }
  }

  const timestamp = event.occurred_at ? Date.parse(event.occurred_at) : Date.now();
  const threadId = message.threadId || event.thread_id;
  const replyTo = `openmail:${sender.address}`;
  const body = message.bodyText ?? event.message.body_text ?? "";
  const subject = message.subject ?? event.message.subject ?? null;
  const legacyTo = message.deliveryRole === "cc" ? null : message.toAddr ?? event.message.to;
  const visibleTo = message.toRecipients?.join(", ") ?? message.headerTo ?? legacyTo;
  const agentText = buildAgentText({
    from: authoritativeFrom,
    to: visibleTo,
    subject,
    threadId,
    messageId: message.id,
    body,
    attachments,
    staged,
    accountId: ctx.accountId,
    inboxId: account.scope === "pod" ? inboxId : undefined,
    category: classification.category,
  });

  await channelRuntime.inbound.run({
    channel: OPENMAIL_CHANNEL_ID,
    accountId: ctx.accountId,
    raw: event,
    turnAdoptionLifecycle: params.lifecycle
      ? bindIngressLifecycleToReplyOptions(params.lifecycle).turnAdoptionLifecycle
      : undefined,
    adapter: {
      ingest: (raw) => ({
        id: message.id,
        timestamp,
        rawText: body,
        textForAgent: agentText,
        textForCommands: "",
        raw,
      }),
      resolveTurn: async (input) => {
        const ctxPayload = channelRuntime.inbound.buildContext({
          channelIngress: "unsupported",
          channel: OPENMAIL_CHANNEL_ID,
          accountId: ctx.accountId,
          messageId: input.id,
          timestamp: input.timestamp,
          from: replyTo,
          sender: { id: sender.address, name: sender.name },
          conversation: {
            kind: "direct",
            id: peerId,
            label: subject ?? sender.address,
            threadId,
          },
          route: {
            agentId: route.agentId,
            accountId: ctx.accountId,
            routeSessionKey: route.sessionKey,
            dispatchSessionKey: route.sessionKey,
          },
          reply: {
            to: replyTo,
            originatingTo: replyTo,
            messageThreadId: threadId,
          },
          message: {
            rawBody: input.rawText,
            commandBody: input.textForCommands,
            bodyForAgent: input.textForAgent,
          },
          extra: {
            OpenMailInboxId: inboxId,
            OpenMailThreadId: threadId,
            OpenMailMessageId: message.id,
            OpenMailSubject: subject ?? undefined,
            OpenMailCategory: classification.category ?? undefined,
            MediaPath: staged.paths[0],
            MediaPaths: staged.paths.length > 0 ? staged.paths : undefined,
            MediaType: staged.types[0],
            MediaTypes: staged.types.length > 0 ? staged.types : undefined,
          },
        });
        return {
          cfg: ctx.cfg,
          channel: OPENMAIL_CHANNEL_ID,
          accountId: ctx.accountId,
          route: { agentId: route.agentId, sessionKey: route.sessionKey },
          ctxPayload,
          delivery: {
            deliver: async (payload) => {
              const collected = collectReplyMedia(payload);
              if (!collected.text && collected.sources.length === 0) return { visibleReplySent: false };
              const files = await loadOutboundAttachments(collected.sources, {
                mediaLocalRoots: getAgentScopedMediaLocalRoots(ctx.cfg, route.agentId),
              });
              const body = replyBody(collected.text, files.length);
              if (!body) return { visibleReplySent: false };
              await api.sendReply({
                inboxId,
                to: sender.address,
                threadId,
                body,
                ...(files.length ? { attachments: files } : {}),
              });
              ctx.setStatus({ ...ctx.getStatus(), accountId: ctx.accountId, lastOutboundAt: Date.now() });
              return { visibleReplySent: true };
            },
            onError: (err, info) => {
              ctx.log?.error?.(`openmail: ${info.kind} reply failed: ${String(err)}`);
            },
          },
          record: {
            onRecordError: (error) =>
              ctx.log?.warn?.(`openmail: session metadata update failed: ${String(error)}`),
          },
        };
      },
    },
  });
  return { kind: "dispatched" };
}
