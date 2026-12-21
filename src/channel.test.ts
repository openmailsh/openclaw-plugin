import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openmailPlugin } from "./channel.js";
import { OpenMailApi } from "./openmail-api.js";

const cfg = {
  channels: { openmail: { apiKey: "om_test", inboxId: "inbox-1", baseUrl: "http://openmail.test" } },
} as never;

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "openmail-channel-")));
  await writeFile(path.join(dir, "report.csv"), "a,b\n1,2\n");
  await writeFile(path.join(dir, "summary.pdf"), "%PDF-1.4\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function sendPayload(ctx: Record<string, unknown>) {
  const outbound = openmailPlugin.outbound!;
  return outbound.sendPayload!({ cfg, to: "openmail:alice@example.com", text: "", mediaLocalRoots: [dir], ...ctx } as never);
}

describe("outbound.sendPayload", () => {
  it("opts into grouped media so a multi-file send arrives as one email", () => {
    const outbound = openmailPlugin.outbound as Record<string, unknown>;
    expect(outbound.sendPayloadGroupsMedia).toBe(true);
    expect(outbound.deliveryCapabilities).toEqual({ durableFinal: { payload: true } });
  });

  it("sends every file in one reply in the thread, after the host's send checks", async () => {
    const order: string[] = [];
    const reply = vi.spyOn(OpenMailApi.prototype, "sendReply").mockImplementation(async (params) => {
      order.push("send");
      expect(params.attachments?.map((f) => f.filename)).toEqual(["report.csv", "summary.pdf"]);
      return { id: "msg-1" } as never;
    });
    const result = await sendPayload({
      threadId: "thread-1",
      payload: { text: "Both files.", mediaUrls: [path.join(dir, "report.csv"), path.join(dir, "summary.pdf")] },
      onPlatformSendDispatch: async () => void order.push("dispatch"),
      assertDirectAdapterHandoff: () => void order.push("handoff"),
    });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0][0]).toMatchObject({ inboxId: "inbox-1", threadId: "thread-1", body: "Both files." });
    expect(order).toEqual(["dispatch", "handoff", "send"]);
    expect(result).toEqual({ channel: "openmail", messageId: "msg-1" });
  });

  it("sends nothing once the host has cancelled the send", async () => {
    const reply = vi.spyOn(OpenMailApi.prototype, "sendReply");
    const controller = new AbortController();
    controller.abort();
    await expect(
      sendPayload({
        threadId: "thread-1",
        signal: controller.signal,
        payload: { text: "Late.", mediaUrls: [path.join(dir, "report.csv")] },
      }),
    ).rejects.toThrow();
    expect(reply).not.toHaveBeenCalled();
  });

  it("stops when the host revokes the send authority", async () => {
    const reply = vi.spyOn(OpenMailApi.prototype, "sendReply");
    await expect(
      sendPayload({
        threadId: "thread-1",
        payload: { text: "Hi." },
        assertDirectAdapterHandoff: () => {
          throw new Error("owner closed");
        },
      }),
    ).rejects.toThrow("owner closed");
    expect(reply).not.toHaveBeenCalled();
  });

  it("refuses a file outside the allowed roots before sending", async () => {
    const reply = vi.spyOn(OpenMailApi.prototype, "sendReply");
    await expect(
      sendPayload({ threadId: "thread-1", payload: { text: "Here.", mediaUrls: ["/etc/hosts"] } }),
    ).rejects.toThrow();
    expect(reply).not.toHaveBeenCalled();
  });
});
