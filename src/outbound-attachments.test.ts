import { mkdtemp, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATTACHMENT_ONLY_BODY,
  collectReplyMedia,
  loadOutboundAttachments,
  replyBody,
} from "./outbound-attachments.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "openmail-attach-")));
  dirs.push(dir);
  return dir;
}

describe("collectReplyMedia", () => {
  it("takes the host's media fields once each and leaves the text alone", () => {
    const collected = collectReplyMedia({
      text: "  Here is the export.\nMEDIA:/tmp/not-parsed.csv\n",
      mediaUrl: "/tmp/report.csv",
      mediaUrls: ["/tmp/notes.txt", "  ", "/tmp/report.csv"],
    });
    expect(collected.text).toBe("Here is the export.\nMEDIA:/tmp/not-parsed.csv");
    expect(collected.sources).toEqual(["/tmp/report.csv", "/tmp/notes.txt"]);
  });
});

describe("loadOutboundAttachments", () => {
  it("loads a file under an allowed root with its type", async () => {
    const dir = await tempDir();
    const csv = path.join(dir, "report.csv");
    await writeFile(csv, "a,b\n1,2\n");
    const [file] = await loadOutboundAttachments([csv], { mediaLocalRoots: [dir] });
    expect(file.filename).toBe("report.csv");
    expect(file.contentType).toMatch(/^text\/csv/);
    expect(file.data).toEqual(Buffer.from("a,b\n1,2\n"));
  });

  it("refuses a file outside the allowed roots", async () => {
    const dir = await tempDir();
    const other = await tempDir();
    const csv = path.join(other, "secret.csv");
    await writeFile(csv, "a,b\n");
    await expect(loadOutboundAttachments([csv], { mediaLocalRoots: [dir] })).rejects.toThrow(/allowed/i);
    await expect(loadOutboundAttachments(["/etc/hosts"], { mediaLocalRoots: [dir] })).rejects.toThrow();
  });

  it("goes through the host reader when one is given", async () => {
    const seen: string[] = [];
    const mediaReadFile = async (filePath: string) => {
      seen.push(filePath);
      return Buffer.from("%PDF-1.4\n");
    };
    const dir = await tempDir();
    const pdf = path.join(dir, "report.pdf");
    await writeFile(pdf, "%PDF-1.4\n");
    const [file] = await loadOutboundAttachments([pdf], { mediaLocalRoots: [dir], mediaReadFile });
    expect(seen.length).toBeGreaterThan(0);
    expect(file).toMatchObject({ filename: "report.pdf", contentType: "application/pdf" });
  });

  it("refuses a file over the cap", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "big.csv");
    await writeFile(file, "");
    await truncate(file, 11);
    await expect(loadOutboundAttachments([file], { mediaLocalRoots: [dir], maxBytes: 10 })).rejects.toThrow();
  });

  it("refuses files that are each under the cap but together over it", async () => {
    const dir = await tempDir();
    const a = path.join(dir, "a.csv");
    const b = path.join(dir, "b.csv");
    await writeFile(a, "123456");
    await writeFile(b, "123456");
    await expect(loadOutboundAttachments([a, b], { mediaLocalRoots: [dir], maxBytes: 10 })).rejects.toThrow(
      /12 bytes; the limit is 10/,
    );
  });
});

describe("replyBody", () => {
  it("uses a short body when the reply is only a file", () => {
    expect(replyBody("  ", 1)).toBe(ATTACHMENT_ONLY_BODY);
    expect(replyBody("Thanks", 1)).toBe("Thanks");
    expect(replyBody("  ", 0)).toBe("");
  });
});
