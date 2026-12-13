import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenMailApi } from "./openmail-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenMailApi client attribution", () => {
  it("identifies itself to the API on every request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await new OpenMailApi("https://api.openmail.sh", "om_test").listInboxes();

    const init = (fetchMock.mock.calls[0] as unknown[])[1] as { headers: Record<string, string> };
    expect(init.headers["X-OpenMail-Client"]).toBe("openclaw");
    expect(init.headers["User-Agent"]).toMatch(/^openmail-openclaw\/\d+\.\d+\.\d+/);
    expect(init.headers.Authorization).toBe("Bearer om_test");
  });

  it("sends a text reply as JSON", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "out_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await new OpenMailApi("https://api.openmail.sh", "om_test").sendReply({
      inboxId: "inb_1",
      to: "ada@example.com",
      threadId: "thr_1",
      body: "Thanks",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("https://api.openmail.sh/v1/inboxes/inb_1/send");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.headers["Idempotency-Key"]).toMatch(/.+/);
    expect(JSON.parse(init.body)).toEqual({ to: "ada@example.com", body: "Thanks", threadId: "thr_1" });
  });

  it("sends attachments as multipart without forcing a JSON content type", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "out_2" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await new OpenMailApi("https://api.openmail.sh", "om_test").sendReply({
      inboxId: "inb_1",
      to: "ada@example.com",
      threadId: "thr_1",
      body: "See attached.",
      attachments: [{ filename: "report.csv", contentType: "text/csv", data: Buffer.from("a,b\n") }],
    });

    const init = (fetchMock.mock.calls[0] as unknown[])[1] as { headers: Record<string, string>; body: FormData };
    expect(init.headers["Content-Type"]).toBeUndefined();
    expect(init.headers["Idempotency-Key"]).toMatch(/.+/);
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.body.get("to")).toBe("ada@example.com");
    expect(init.body.get("body")).toBe("See attached.");
    expect(init.body.get("threadId")).toBe("thr_1");
    expect(init.body.get("subject")).toBeNull();
    const file = init.body.get("attachments");
    expect(file).toBeInstanceOf(File);
    expect((file as File).name).toBe("report.csv");
    expect(await (file as File).text()).toBe("a,b\n");
  });
});
