// Full channel plugin: setup surface + status + gateway lifecycle + outbound.
import { describeAccountSnapshot } from "openclaw/plugin-sdk/account-helpers";
import { createChatChannelPlugin, type ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  buildBaseChannelStatusSummary,
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import {
  listOpenMailAccountIds,
  OPENMAIL_CHANNEL_ID,
  resolveDefaultOpenMailAccountId,
  resolveOpenMailAccount,
  type ResolvedOpenMailAccount,
} from "./accounts.js";
import { openmailChannelConfigSchema } from "./config-schema.js";
import { startOpenMailGatewayAccount } from "./gateway.js";
import { OpenMailApi } from "./openmail-api.js";
import {
  ATTACHMENT_ONLY_BODY,
  collectReplyMedia,
  loadOutboundAttachments,
  type OutboundMediaPolicy,
  replyBody,
} from "./outbound-attachments.js";
import { collectRuntimeConfigAssignments, secretTargetRegistryEntries } from "./secret-contract.js";
import { OPENMAIL_META, openmailSetupPlugin } from "./setup.js";
import {
  buildOpenMailToolContext,
  resolveOpenMailAutoThreadId,
  sameOpenMailCorrespondent,
} from "./threading.js";

type OpenMailProbe =
  | { ok: true; address: string; error: null }
  | { ok: false; address: null; error: string };

function stripPrefix(to: string): string {
  return to.replace(/^(openmail|email|mail):/i, "").trim();
}

// Not in the 2026.9 SDK types this plugin builds against; spread so older types accept it.
const GROUPED_MEDIA = { sendPayloadGroupsMedia: true };

export const openmailPlugin: ChannelPlugin<ResolvedOpenMailAccount, OpenMailProbe> =
  createChatChannelPlugin({
    base: {
      id: OPENMAIL_CHANNEL_ID,
      meta: OPENMAIL_META,
      capabilities: { chatTypes: ["direct"], threads: true, media: true },
      setupContract: openmailSetupPlugin.setupContract,
      setupWizard: openmailSetupPlugin.setupWizard,
      reload: { configPrefixes: ["channels.openmail"] },
      configSchema: openmailChannelConfigSchema,
      config: {
        listAccountIds: listOpenMailAccountIds,
        resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
          resolveOpenMailAccount({ cfg, accountId }),
        defaultAccountId: resolveDefaultOpenMailAccountId,
        isConfigured: (account) => account.configured,
        isEnabled: (account) => account.enabled,
        describeAccount: (account) =>
          describeAccountSnapshot({
            account,
            configured: account.configured,
            extra: { scope: account.scope, inboxId: account.inboxId, podId: account.podId, baseUrl: account.baseUrl },
          }),
      },
      status: createComputedAccountStatusAdapter<ResolvedOpenMailAccount, OpenMailProbe>({
        defaultRuntime: createDefaultChannelRuntimeState("default"),
        buildChannelSummary: ({ snapshot }) => buildBaseChannelStatusSummary(snapshot),
        probeAccount: async ({ account }) => {
          if (!account.apiKey || !(account.inboxId || account.podId)) {
            return { ok: false, address: null, error: "missing apiKey or inboxId/podId" };
          }
          const api = new OpenMailApi(account.baseUrl, account.apiKey);
          try {
            if (account.scope === "pod" && account.podId) {
              const pod = await api.getPod(account.podId);
              const inboxes = (await api.listInboxes()).filter((i) => i.podId === pod.id);
              return {
                ok: true,
                address: `pod ${pod.name ?? pod.id}, ${inboxes.length} inbox(es)`,
                error: null,
              };
            }
            const inbox = await api.getInbox(account.inboxId!);
            return { ok: true, address: inbox.address, error: null };
          } catch (err) {
            return { ok: false, address: null, error: String(err) };
          }
        },
        formatCapabilitiesProbe: ({ probe }) => [
          probe.ok
            ? { text: `OpenMail: ${probe.address}` }
            : { text: `OpenMail: unreachable (${probe.error})`, tone: "error" as const },
        ],
        collectStatusIssues: (accounts) =>
          accounts.flatMap((account) =>
            account.configured
              ? []
              : [
                  {
                    channel: OPENMAIL_CHANNEL_ID,
                    accountId: account.accountId,
                    kind: "config",
                    message: "OpenMail account is missing apiKey or inboxId/podId",
                    fix: "Run `openclaw channels add openmail --api-key <key>` (add --pod <id> for a whole pod).",
                  },
                ],
          ),
        resolveAccountSnapshot: ({ account }) => ({
          accountId: account.accountId,
          name: account.name ?? undefined,
          enabled: account.enabled,
          configured: account.configured,
          extra: { scope: account.scope, inboxId: account.inboxId, podId: account.podId },
        }),
      }),
      gateway: {
        startAccount: async (ctx) => await startOpenMailGatewayAccount(ctx),
      },
      secrets: { secretTargetRegistryEntries, collectRuntimeConfigAssignments },
      messaging: {
        targetPrefixes: ["openmail", "email", "mail"],
        targetIdComparison: "lowercase",
        // A target is an email address, optionally prefixed.
        normalizeTarget: (raw) => {
          const address = stripPrefix(raw).toLowerCase();
          return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? address : undefined;
        },
        inferTargetChatType: () => "direct",
        targetResolver: {
          looksLikeId: (raw) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(stripPrefix(raw)),
          hint: "an email address, e.g. person@example.com",
        },
      },
    },
    // A message-tool send inherits the current email thread only for the same
    // correspondent. buildToolContext is what puts that thread on the tool context.
    threading: {
      buildToolContext: ({ context, hasRepliedRef }) =>
        buildOpenMailToolContext({ context, hasRepliedRef }),
      resolveAutoThreadId: ({ to, toolContext }) => resolveOpenMailAutoThreadId({ to, toolContext }),
      matchesToolContextTarget: ({ target, toolContext }) =>
        sameOpenMailCorrespondent(target, toolContext),
    },
    // Proactive sends (agent-initiated, cron, `openclaw message send`). In-thread
    // replies to inbound mail go through the turn's delivery adapter instead.
    // sendMedia is required: without it the host drops the file and still reports success.
    // sendPayload with sendPayloadGroupsMedia makes one email carry every file of a
    // multi-file send; without it the host calls sendMedia once per file, one email each.
    // Hosts older than 2026.10 ignore the opt-in and keep the per-file path.
    outbound: {
      base: {
        deliveryMode: "direct",
        textChunkLimit: 100_000,
        deliveryCapabilities: { durableFinal: { payload: true } },
        ...GROUPED_MEDIA,
        sendPayload: async (ctx) => {
          const { text, sources } = collectReplyMedia(ctx.payload);
          const result = await deliverOutbound({
            ...ctx,
            text,
            mediaSources: sources,
            media: {
              mediaAccess: ctx.mediaAccess,
              mediaLocalRoots: ctx.mediaLocalRoots,
              mediaReadFile: ctx.mediaReadFile,
            },
            // The host requires a grouped sender to recheck cancellation and its own
            // send authority after loading files and right before the API call.
            beforeSend: async () => {
              // signal is on the payload context from 2026.10; the 2026.9 types lack it.
              (ctx as { signal?: AbortSignal }).signal?.throwIfAborted();
              await ctx.onPlatformSendDispatch?.();
              ctx.assertDirectAdapterHandoff?.();
            },
          });
          return { channel: OPENMAIL_CHANNEL_ID, ...result };
        },
      },
      attachedResults: {
        channel: OPENMAIL_CHANNEL_ID,
        sendText: async (ctx) => deliverOutbound(ctx),
        sendMedia: async (ctx) => {
          const mediaUrl = ctx.mediaUrl?.trim();
          if (!mediaUrl) throw new Error("OpenMail media send requires a file");
          return deliverOutbound({
            ...ctx,
            mediaSources: [mediaUrl],
            media: {
              mediaAccess: ctx.mediaAccess,
              mediaLocalRoots: ctx.mediaLocalRoots,
              mediaReadFile: ctx.mediaReadFile,
            },
          });
        },
      },
    },
  });

async function deliverOutbound(params: {
  cfg: OpenClawConfig;
  to: string;
  text?: string;
  accountId?: string | null;
  threadId?: string | number | null;
  mediaSources?: string[];
  media?: OutboundMediaPolicy;
  beforeSend?: () => Promise<void>;
}): Promise<{ messageId: string }> {
  const account = resolveOpenMailAccount({ cfg: params.cfg, accountId: params.accountId });
  if (!account.apiKey || !(account.inboxId || account.podId)) {
    throw new Error("OpenMail account is not configured");
  }
  const api = new OpenMailApi(account.baseUrl, account.apiKey);
  const address = stripPrefix(params.to);
  const files = params.mediaSources?.length
    ? await loadOutboundAttachments(params.mediaSources, params.media)
    : [];
  const body = replyBody(params.text ?? "", files.length);
  if (!body) throw new Error("OpenMail send requires text or an attachment");
  const thread = params.threadId ? String(params.threadId) : undefined;
  if (thread) {
    // Pod scope: answer from whichever inbox owns the thread.
    const inboxId = account.inboxId ?? (await api.threadPage(thread, { limit: 1 })).inboxId;
    if (!inboxId) throw new Error(`OpenMail thread ${thread} is not visible to this account`);
    await params.beforeSend?.();
    const result = await api.sendReply({
      inboxId,
      to: address,
      threadId: thread,
      body,
      ...(files.length ? { attachments: files } : {}),
    });
    return { messageId: String(result.id ?? result.messageId ?? "") };
  }
  if (!account.inboxId) {
    // A pod has many possible senders; a bare address does not say which.
    throw new Error(
      `OpenMail account "${account.accountId}" covers a whole pod; a new thread needs the sending inbox. Use: openclaw openmail -- send --inbox-id <id> --to ${address} --subject ... --body ...`,
    );
  }
  await params.beforeSend?.();
  const result = await api.sendNew({
    inboxId: account.inboxId,
    to: address,
    subject: firstLineAsSubject(body, files),
    body,
    ...(files.length ? { attachments: files } : {}),
  });
  return { messageId: String(result.id ?? result.messageId ?? "") };
}

function firstLineAsSubject(text: string, files: { filename: string }[]): string {
  const line = text.split("\n").find((l) => l.trim())?.trim();
  const usable =
    line && line !== ATTACHMENT_ONLY_BODY
      ? line
      : files[0]
        ? `File: ${files[0].filename}`
        : "Message from your agent";
  return usable.length > 78 ? `${usable.slice(0, 75)}...` : usable;
}
