import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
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
  const dir = await mkdtemp(path.join(tmpdir(), "openmail-attach-"));
  dirs.push(dir);
  return dir;
}

describe("collectReplyMedia", () => {
  it("keeps text and takes host media plus MEDIA lines, once each", () => {
    const collected = collectReplyMedia({
      text: "Here is the export.\nMEDIA:/tmp/report.csv\nMEDIA:</tmp/extra.pdf>\nThanks.",
      mediaUrl: "/tmp/report.csv",
      mediaUrls: ["/tmp/notes.txt", "  "],
    });
    expect(collected.text).toBe("Here is the export.\nThanks.");
    expect(collected.sources).toEqual(["/tmp/report.csv", "/tmp/notes.txt", "/tmp/extra.pdf"]);
  });

  it("treats a file URL and its path as the same file", () => {
    const collected = collectReplyMedia({
      text: "MEDIA:file:///tmp/report.csv",
      mediaUrls: ["/tmp/report.csv"],
    });
    expect(collected.sources).toEqual(["/tmp/report.csv"]);
    expect(collected.text).toBe("");
  });
});

describe("loadOutboundAttachments", () => {
  it("reads a local file, and uses the host reader for every source when one is given", async () => {
    const dir = await tempDir();
    const csv = path.join(dir, "report.csv");
    await writeFile(csv, "a,b\n1,2\n");
    const fromDisk = await loadOutboundAttachments([csv]);
    expect(fromDisk).toEqual([
      { filename: "report.csv", contentType: "text/csv", data: Buffer.from("a,b\n1,2\n") },
    ]);

    const readFile = async (filePath: string) => Buffer.from(`via-host:${filePath}`);
    const fromHost = await loadOutboundAttachments(["/sandbox/report.pdf"], { readFile });
    expect(fromHost).toEqual([
      { filename: "report.pdf", contentType: "application/pdf", data: Buffer.from("via-host:/sandbox/report.pdf") },
    ]);
  });

  it("refuses a URL and a missing file instead of sending without it", async () => {
    await expect(loadOutboundAttachments(["https://example.com/report.csv"])).rejects.toThrow(/local file path/);
    await expect(loadOutboundAttachments(["/tmp/openmail-missing-report.csv"])).rejects.toThrow(/could not attach/i);
  });

  it("refuses a file over the cap before reading it", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "big.csv");
    await writeFile(file, "");
    await truncate(file, 11);
    await expect(loadOutboundAttachments([file], { maxBytes: 10 })).rejects.toThrow(/11 bytes/);
  });
});

describe("replyBody", () => {
  it("uses a short body when the reply is only a file", () => {
    expect(replyBody("  ", 1)).toBe(ATTACHMENT_ONLY_BODY);
    expect(replyBody("Thanks", 1)).toBe("Thanks");
    expect(replyBody("  ", 0)).toBe("");
  });
});
