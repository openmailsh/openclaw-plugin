import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import { resolveOpenMailAccount, type ResolvedOpenMailAccount } from "./accounts.js";
import { dispatchOpenMailMessage, type OpenMailMessageReceived } from "./inbound.js";
import { setupAdapter } from "./setup.js";
import { stageInboundAttachments } from "./media.js";
import type { OpenMailApi, OpenMailMessage } from "./openmail-api.js";

vi.mock("./media.js", () => ({
  stageInboundAttachments: vi.fn(async () => ({ paths: ["/tmp/a.png"], types: ["image/png"], skipped: [] })),
}));

const account: ResolvedOpenMailAccount = {
  accountId: "default",
  name: undefined,
  enabled: true,
  configured: true,
  apiKey: "k",
  scope: "inbox",
  inboxId: "inb_1",
  podId: null,
  baseUrl: "https://api.openmail.sh",
  mode: "channel",
  mediaMaxMb: 20,
  inboxes: {},
};

const event: OpenMailMessageReceived = {
  event: "message.received",
  event_id: "evt_1",
  inbox_id: "inb_1",
  thread_id: "thr_1",
  message: { id: "msg_1", from: "Ada <ada@example.com>", subject: "Hi", body_text: "hello" },
};

const apiMessage: OpenMailMessage = {
  id: "msg_1",
  threadId: "thr_1",
  direction: "inbound",
  fromAddr: "ada@example.com",
  toAddr: "agent@omail.sh",
  subject: "Hi",
  bodyText: "hello",
  attachments: [],
};

const mailNotice = "Tell the user that new mail arrived in OpenMail. Open the thread only if the user asks.";
const apiThreadId = "f7ceaf86-b692-41e1-83c2-58af3cc47d41";

function harness(
  found: OpenMailMessage | null,
  overrides: Partial<ResolvedOpenMailAccount> = {},
  cfg: Record<string, unknown> = {},
) {
  const run = vi.fn(async (params: { adapter: { ingest: (raw: unknown) => unknown; resolveTurn: (i: unknown) => Promise<unknown> } }) => {
    const ingested = params.adapter.ingest(event) as { id: string };
    return await params.adapter.resolveTurn(ingested);
  });
  const buildContext = vi.fn((p: unknown) => p);
  const ctx = {
    account: { ...account, ...overrides },
    accountId: overrides.accountId ?? account.accountId,
    cfg,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    setStatus: vi.fn(),
    getStatus: vi.fn(() => ({})),
    channelRuntime: {
      inbound: { run, buildContext },
      routing: { resolveAgentRoute: vi.fn(() => ({ agentId: "main", sessionKey: "s" })) },
    },
  } as unknown as ChannelGatewayContext<ResolvedOpenMailAccount>;
  const api = {
    findMessage: vi.fn(async () => found),
    sendReply: vi.fn(async () => ({ id: "out_1" })),
  } as unknown as OpenMailApi & { findMessage: ReturnType<typeof vi.fn>; sendReply: ReturnType<typeof vi.fn> };
  return { ctx, api, run, buildContext };
}

describe("dispatchOpenMailMessage re-authorization", () => {
  it("dispatches when the API confirms the message and the sender is allowed", async () => {
    const { ctx, api, run, buildContext } = harness(apiMessage);
    const out = await dispatchOpenMailMessage({ ctx, event, api });
    expect(out).toEqual({ kind: "dispatched" });
    expect(api.findMessage).toHaveBeenCalledWith("thr_1", "msg_1");
    expect(run).toHaveBeenCalledTimes(1);
    const built = buildContext.mock.calls[0][0] as { reply: { to: string }; sender: { id: string } };
    expect(built.reply.to).toBe("openmail:ada@example.com");
    expect(built.sender.id).toBe("ada@example.com");
  });

  it("drops a frame whose (thread, message) pair OpenMail does not know", async () => {
    const { ctx, api, run } = harness(null);
    const out = await dispatchOpenMailMessage({ ctx, event, api });
    expect(out).toMatchObject({ kind: "dropped", reason: expect.stringMatching(/not found/) });
    expect(run).not.toHaveBeenCalled();
  });

  it("warns when the frame's From disagrees with the API, and trusts the API", async () => {
    const { ctx, api, buildContext } = harness({ ...apiMessage, fromAddr: "mallory@evil.io" });
    const out = await dispatchOpenMailMessage({ ctx, event, api });
    expect(out).toEqual({ kind: "dispatched" });
    expect(ctx.log?.warn).toHaveBeenCalledWith(expect.stringMatching(/claimed From ada@example.com but the API says mallory@evil.io/));
    const built = buildContext.mock.calls[0][0] as { reply: { to: string } };
    expect(built.reply.to).toBe("openmail:mallory@evil.io");
  });

  it("replies to the API's From even when the frame lies about an allowed sender", async () => {
    const { ctx, api, buildContext } = harness({ ...apiMessage, fromAddr: "Ada Real <ada@example.com>" });
    const spoofed = { ...event, message: { ...event.message, from: "mallory@evil.io" } };
    const out = await dispatchOpenMailMessage({ ctx, event: spoofed, api });
    expect(out).toEqual({ kind: "dispatched" });
    const built = buildContext.mock.calls[0][0] as { reply: { to: string } };
    expect(built.reply.to).toBe("openmail:ada@example.com");
  });

  it("drops events addressed to a different inbox", async () => {
    const { ctx, api } = harness(apiMessage);
    const out = await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_other" }, api });
    expect(out).toMatchObject({ kind: "dropped", reason: expect.stringMatching(/inbox inb_other/) });
    expect(api.findMessage).not.toHaveBeenCalled();
  });

  it("drops its own outbound messages", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, direction: "outbound" });
    const out = await dispatchOpenMailMessage({ ctx, event, api });
    expect(out).toMatchObject({ kind: "dropped", reason: /outbound/ });
    expect(run).not.toHaveBeenCalled();
  });

  it("propagates transient API errors so the durable queue retries", async () => {
    const { ctx, api } = harness(apiMessage);
    api.findMessage.mockRejectedValueOnce(new Error("503"));
    await expect(dispatchOpenMailMessage({ ctx, event, api })).rejects.toThrow("503");
  });

  it("passes staged attachments through as MediaPaths", async () => {
    const { ctx, api, buildContext } = harness({
      ...apiMessage,
      attachments: [{ filename: "a.png", contentType: "image/png", sizeBytes: 10 }],
    });
    await dispatchOpenMailMessage({ ctx, event, api });
    const built = buildContext.mock.calls[0][0] as { extra: Record<string, unknown> };
    expect(built.extra.MediaPaths).toEqual(["/tmp/a.png"]);
    expect(built.extra.MediaTypes).toEqual(["image/png"]);
  });
});

describe("dispatchOpenMailMessage channel replies", () => {
  it("delivers an in-thread reply after a legacy account re-authenticates without choosing a mode", async () => {
    const cfg = setupAdapter.applyAccountConfig({
      cfg: { channels: { openmail: { apiKey: "old", inboxId: "inb_1" } } },
      accountId: "default", input: { apiKey: "replacement" },
    });
    const { ctx, api, run } = harness(
      { ...apiMessage, category: "personal", autoReplyable: true },
      resolveOpenMailAccount({ cfg }),
    );
    await dispatchOpenMailMessage({ ctx, event, api });
    const turn = await run.mock.results[0].value as { delivery: { deliver(payload: { text: string }): Promise<unknown> } };
    await turn.delivery.deliver({ text: "Thanks, Ada" });
    expect(api.sendReply).toHaveBeenCalledExactlyOnceWith({
      inboxId: "inb_1", to: "ada@example.com", threadId: "thr_1", body: "Thanks, Ada",
    });
  });

  // Files must live under the agent's media roots (its workspace here), the
  // same rule OpenClaw applies to every other channel.
  async function workspace() {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "openmail-reply-")));
    return { dir, cfg: { agents: { defaults: { workspace: dir } } } };
  }
  type Turn = { delivery: { deliver(payload: unknown): Promise<{ visibleReplySent: boolean }> } };

  it("attaches every file on the reply payload to that one email", async () => {
    const { dir, cfg } = await workspace();
    try {
      const csv = path.join(dir, "report.csv");
      const pdf = path.join(dir, "notes.pdf");
      await writeFile(csv, "a,b\n");
      await writeFile(pdf, "%PDF-1.4\n");
      const { ctx, api, run } = harness(apiMessage, {}, cfg);
      await dispatchOpenMailMessage({ ctx, event, api });
      const turn = (await run.mock.results[0].value) as Turn;
      const result = await turn.delivery.deliver({
        text: "The export is attached.",
        mediaUrl: csv,
        mediaUrls: [pdf, csv],
      });
      expect(result).toEqual({ visibleReplySent: true });
      expect(api.sendReply).toHaveBeenCalledExactlyOnceWith({
        inboxId: "inb_1",
        to: "ada@example.com",
        threadId: "thr_1",
        body: "The export is attached.",
        attachments: [
          expect.objectContaining({ filename: "report.csv", data: Buffer.from("a,b\n") }),
          expect.objectContaining({ filename: "notes.pdf", contentType: "application/pdf" }),
        ],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends a file-only reply under the original file name", async () => {
    const { dir, cfg } = await workspace();
    try {
      const staged = path.join(dir, "report---6c28c75d-73ab-4cd9-94a8-baf364b3550a.csv");
      await writeFile(staged, "a,b\n");
      const { ctx, api, run } = harness(apiMessage, {}, cfg);
      await dispatchOpenMailMessage({ ctx, event, api });
      const turn = (await run.mock.results[0].value) as Turn;
      await turn.delivery.deliver({ text: "", mediaUrls: [staged] });
      expect(api.sendReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          body: "See attached.",
          attachments: [expect.objectContaining({ filename: "report.csv", data: Buffer.from("a,b\n") })],
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends nothing when a file is outside the agent's media roots or missing", async () => {
    const { dir, cfg } = await workspace();
    try {
      const { ctx, api, run } = harness(apiMessage, {}, cfg);
      await dispatchOpenMailMessage({ ctx, event, api });
      const turn = (await run.mock.results[0].value) as Turn;
      await expect(turn.delivery.deliver({ text: "Here", mediaUrls: ["/etc/hosts"] })).rejects.toThrow();
      await expect(
        turn.delivery.deliver({ text: "Here", mediaUrls: [path.join(dir, "missing.csv")] }),
      ).rejects.toThrow();
      expect(api.sendReply).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves MEDIA: text the host did not turn into a file as text", async () => {
    // OpenClaw keeps a MEDIA: line as text when it is in a code block or
    // the path was refused. Re-parsing it here would bypass that check.
    const { ctx, api, run } = harness(apiMessage);
    await dispatchOpenMailMessage({ ctx, event, api });
    const turn = (await run.mock.results[0].value) as Turn;
    const text = "Put this in your config:\n\n```\nMEDIA:/etc/hosts\n```";
    await turn.delivery.deliver({ text });
    expect(api.sendReply).toHaveBeenCalledExactlyOnceWith({
      inboxId: "inb_1",
      to: "ada@example.com",
      threadId: "thr_1",
      body: text,
    });
  });

  it.each([
    { fields: { toRecipients: ["sam@example.com", "alex@example.com"] }, expected: "To: sam@example.com, alex@example.com" },
    { fields: { toRecipients: [], headerTo: "hidden@example.com" }, expected: undefined },
    { fields: { headerTo: "review@example.com", deliveryRole: "cc" }, expected: "To: review@example.com" },
    { fields: { deliveryRole: "cc" }, expected: undefined },
    { fields: {}, expected: "To: agent@omail.sh" },
  ])("displays the visible To header for $fields", async ({ fields, expected }) => {
    const { ctx, api, buildContext } = harness({ ...apiMessage, ...fields });
    await dispatchOpenMailMessage({ ctx, event, api });
    const built = buildContext.mock.calls[0][0] as { message: { bodyForAgent: string } };
    expect(built.message.bodyForAgent.split("\n").find(line => line.startsWith("To: "))).toBe(expected);
  });
});

describe("dispatchOpenMailMessage notifications", () => {
  it("sends only an arrival notice for personal mail after new account setup", async () => {
    const cfg = setupAdapter.applyAccountConfig({
      cfg: {}, accountId: "default", input: { apiKey: "k", inboxId: "inb_1" },
    });
    const { ctx, api, run } = harness(
      { ...apiMessage, category: "personal", autoReplyable: true, threadId: apiThreadId },
      resolveOpenMailAccount({ cfg }),
    );
    const notifyRuntime = { enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() };
    await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledExactlyOnceWith(
      `${mailNotice}\nAccount: default\nThread: ${apiThreadId}`, expect.anything(),
    );
    expect(run).not.toHaveBeenCalled();
    expect(api.sendReply).not.toHaveBeenCalled();
  });

  it.each(["notify", "channel"] as const)("queues only an arrival notice and reference in %s mode", async (mode) => {
    const { ctx, api, run } = harness({
      ...apiMessage,
      threadId: apiThreadId,
      fromAddr: "Mail Sender <sender@example.com>",
      toRecipients: ["recipient@example.com"],
      subject: "Private subject",
      bodyText: "Private body",
      attachments: [
        { id: "att_1", filename: "private-report.pdf", parsedText: "Private attachment text" },
        { id: "att_2", filename: "private-image.png" },
      ],
      category: mode === "notify" ? "personal" : "automated",
      autoReplyable: mode === "notify",
    }, { mode });
    vi.mocked(stageInboundAttachments).mockClear();
    const notifyRuntime = { enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() };
    const out = await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(out).toEqual({ kind: "dispatched" });
    expect(stageInboundAttachments).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(api.sendReply).not.toHaveBeenCalled();
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledExactlyOnceWith(
      `${mailNotice}\nAccount: default\nThread: ${apiThreadId}`,
      { sessionKey: "agent:main:main", contextKey: "openmail:default:msg_1" },
    );
    expect(notifyRuntime.requestHeartbeat).toHaveBeenCalledWith(
      expect.objectContaining({ intent: "immediate", sessionKey: "agent:main:main" }),
    );
  });

  it.each([
    { accountId: "default", threadId: "" },
    { accountId: "default", threadId: `${apiThreadId}\nextra text` },
    { accountId: "unusable\naccount", threadId: apiThreadId },
  ])("omits unusable references without falling back to the websocket thread", async ({ accountId, threadId }) => {
    const { ctx, api } = harness({ ...apiMessage, threadId }, { mode: "notify", accountId });
    const notifyRuntime = { enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() };
    const frame = { ...event, thread_id: "820e59af-e40b-4f6a-8066-12d32b8a1be8" };
    const out = await dispatchOpenMailMessage({ ctx, event: frame, api, notifyRuntime });
    expect(out).toEqual({ kind: "dispatched" });
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledWith(mailNotice, expect.anything());
  });

  it("wakes the main session with a session event on hosts without requestHeartbeat", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, threadId: apiThreadId }, { mode: "notify" });
    const notifyRuntime = {
      enqueueSystemEvent: vi.fn(() => true),
      enqueueSessionEvent: vi.fn(() => ({ accepted: Promise.resolve({ ok: true as const }) })),
    };
    const out = await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(out).toEqual({ kind: "dispatched" });
    expect(notifyRuntime.enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
      `${mailNotice}\nAccount: default\nThread: ${apiThreadId}`,
      { agentId: "main", sessionKey: "agent:main:main", contextKey: "openmail:default:msg_1", createIfMissing: true },
    );
    expect(notifyRuntime.enqueueSystemEvent).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("throws so the queue retries when the session event is not admitted", async () => {
    const { ctx, api } = harness(apiMessage, { mode: "notify" });
    const notifyRuntime = {
      enqueueSystemEvent: vi.fn(() => true),
      enqueueSessionEvent: vi.fn(() => ({ accepted: Promise.resolve({ ok: false as const, error: "busy" }) })),
    };
    await expect(dispatchOpenMailMessage({ ctx, event, api, notifyRuntime })).rejects.toThrow(/not admitted: busy/);
  });

  it("still requires the API to know the message before notifying", async () => {
    const { ctx, api } = harness(null, { mode: "notify" });
    const notifyRuntime = { enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() };
    const out = await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(out.kind).toBe("dropped");
    expect(notifyRuntime.enqueueSystemEvent).not.toHaveBeenCalled();
  });
});

describe("dispatchOpenMailMessage classification", () => {
  const notify = () => ({ enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() });

  it("replies to personal mail in channel mode", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, category: "personal", autoReplyable: true, verdict: "clean" });
    const notifyRuntime = notify();
    await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(run).toHaveBeenCalled();
    expect(notifyRuntime.enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("hands automated mail to the agent without a reply turn", async () => {
    const { ctx, api, run } = harness({
      ...apiMessage,
      fromAddr: "noreply@github.com",
      category: "automated",
      autoReplyable: false,
      verdict: "clean",
    });
    const notifyRuntime = notify();
    const out = await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
    expect(out).toEqual({ kind: "dispatched" });
    expect(run).not.toHaveBeenCalled();
    expect(api.sendReply).not.toHaveBeenCalled();
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledWith(mailNotice, expect.anything());
    expect(notifyRuntime.requestHeartbeat).toHaveBeenCalled();
    expect(ctx.log?.info).toHaveBeenCalledWith(expect.stringMatching(/automated mail .* without a reply turn/));
  });

  it("treats marketing and bounces the same way", async () => {
    for (const category of ["marketing", "bounce"] as const) {
      const { ctx, api, run } = harness({ ...apiMessage, category, autoReplyable: false, verdict: "clean" });
      const notifyRuntime = notify();
      await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
      expect(run).not.toHaveBeenCalled();
      expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledTimes(1);
    }
  });

  it("drops spam and malicious mail in every mode", async () => {
    for (const mode of ["channel", "notify"] as const) {
      for (const verdict of ["spam", "malicious"] as const) {
        const { ctx, api, run } = harness({ ...apiMessage, category: verdict, autoReplyable: false, verdict }, { mode });
        const notifyRuntime = notify();
        const out = await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime });
        expect(out).toMatchObject({ kind: "dropped", reason: expect.stringContaining(verdict) });
        expect(run).not.toHaveBeenCalled();
        expect(notifyRuntime.enqueueSystemEvent).not.toHaveBeenCalled();
      }
    }
  });

  it("keeps replying to unclassified messages", async () => {
    const { ctx, api, run } = harness(apiMessage);
    await dispatchOpenMailMessage({ ctx, event, api, notifyRuntime: notify() });
    expect(run).toHaveBeenCalled();
  });

  it("falls back to the frame's classification when the API copy has none", async () => {
    const { ctx, api, run } = harness(apiMessage);
    const notifyRuntime = notify();
    await dispatchOpenMailMessage({
      ctx,
      event: { ...event, message: { ...event.message, category: "automated", auto_replyable: false, verdict: "clean" } },
      api,
      notifyRuntime,
    });
    expect(run).not.toHaveBeenCalled();
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("prefers the API's classification over the frame's", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, category: "personal", autoReplyable: true, verdict: "clean" });
    await dispatchOpenMailMessage({
      ctx,
      event: { ...event, message: { ...event.message, auto_replyable: false } },
      api,
      notifyRuntime: notify(),
    });
    expect(run).toHaveBeenCalled();
  });
});

describe("dispatchOpenMailMessage pod scope", () => {
  const podAccount: Partial<ResolvedOpenMailAccount> = { scope: "pod", inboxId: null, podId: "pod_1" };

  it("replies from the inbox that received the mail and keys the conversation per inbox", async () => {
    const { ctx, api, buildContext } = harness({ ...apiMessage, inboxId: "inb_7" }, podAccount);
    const out = await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_7" }, api });
    expect(out).toEqual({ kind: "dispatched" });
    const built = buildContext.mock.calls[0][0] as {
      conversation: { id: string };
      extra: { OpenMailInboxId: string };
    };
    expect(built.conversation.id).toBe("inb_7/ada@example.com");
    expect(built.extra.OpenMailInboxId).toBe("inb_7");
    const routing = (ctx.channelRuntime as unknown as { routing: { resolveAgentRoute: ReturnType<typeof vi.fn> } })
      .routing.resolveAgentRoute;
    expect(routing.mock.calls[0][0]).toMatchObject({ peer: { id: "inb_7/ada@example.com" } });
  });

  it("does not drop events for other inboxes in the pod", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, inboxId: "inb_9" }, podAccount);
    const out = await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_9" }, api });
    expect(out.kind).toBe("dispatched");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("tells the agent which inbox it is in", async () => {
    const { ctx, api, run } = harness({ ...apiMessage, inboxId: "inb_7" }, podAccount);
    await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_7" }, api });
    const params = run.mock.calls[0][0] as { adapter: { ingest: (raw: unknown) => { textForAgent: string } } };
    expect(params.adapter.ingest(event).textForAgent).toContain("Inbox: inb_7");
  });
});

describe("dispatchOpenMailMessage per-inbox overrides", () => {
  const pod: Partial<ResolvedOpenMailAccount> = { scope: "pod", inboxId: null, podId: "pod_1" };

  it("drops mail for an inbox set to tool mode, by id", async () => {
    const { ctx, api, run } = harness(
      { ...apiMessage, inboxId: "inb_7" },
      { ...pod, inboxes: { inb_7: { mode: "tool" } } },
    );
    const out = await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_7" }, api });
    expect(out).toMatchObject({ kind: "dropped", reason: expect.stringMatching(/tool mode/) });
    expect(run).not.toHaveBeenCalled();
  });

  it("switches one inbox to notify, keyed by address, and leaves the rest in channel mode", async () => {
    const inboxAddress = vi.fn(async (id: string) => (id === "inb_7" ? "Me@omail.sh" : "sales@omail.sh"));
    const notifyRuntime = { enqueueSystemEvent: vi.fn(() => true), requestHeartbeat: vi.fn() };
    const overrides = { ...pod, accountId: "outreach", inboxes: { "me@omail.sh": { mode: "notify" as const } } };

    const a = harness({ ...apiMessage, inboxId: "inb_7", threadId: apiThreadId }, overrides);
    await dispatchOpenMailMessage({ ctx: a.ctx, event: { ...event, inbox_id: "inb_7" }, api: a.api, notifyRuntime, inboxAddress });
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledWith(
      `${mailNotice}\nAccount: outreach\nThread: ${apiThreadId}`,
      expect.anything(),
    );
    expect(a.run).not.toHaveBeenCalled();

    const b = harness({ ...apiMessage, inboxId: "inb_8" }, overrides);
    await dispatchOpenMailMessage({ ctx: b.ctx, event: { ...event, inbox_id: "inb_8" }, api: b.api, notifyRuntime, inboxAddress });
    expect(b.run).toHaveBeenCalledTimes(1);
    expect(notifyRuntime.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("does not look up addresses when overrides are keyed by id only", async () => {
    const inboxAddress = vi.fn(async () => "x@omail.sh");
    const { ctx, api } = harness({ ...apiMessage, inboxId: "inb_7" }, { ...pod, inboxes: { inb_9: { mode: "tool" } } });
    await dispatchOpenMailMessage({ ctx, event: { ...event, inbox_id: "inb_7" }, api, inboxAddress });
    expect(inboxAddress).not.toHaveBeenCalled();
  });
});
