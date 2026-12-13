import { describe, expect, it } from "vitest";
import {
  buildOpenMailToolContext,
  resolveOpenMailAutoThreadId,
  sameOpenMailCorrespondent,
} from "./threading.js";

const thread = "thr_1";

describe("OpenMail thread inheritance", () => {
  it("copies the inbound thread onto the tool context", () => {
    const hasRepliedRef = { value: false };
    expect(
      buildOpenMailToolContext({
        context: { To: "openmail:Ada@Example.com", MessageThreadId: thread },
        hasRepliedRef,
      }),
    ).toEqual({
      currentChannelId: "openmail:Ada@Example.com",
      currentMessagingTarget: "openmail:Ada@Example.com",
      currentThreadTs: thread,
      hasRepliedRef,
    });
  });

  it("returns the current thread only for the same correspondent", () => {
    const toolContext = buildOpenMailToolContext({
      context: { To: "openmail:ada@example.com", MessageThreadId: thread },
    });
    expect(resolveOpenMailAutoThreadId({ to: "ada@example.com", toolContext })).toBe(thread);
    expect(resolveOpenMailAutoThreadId({ to: "openmail:Ada@Example.com", toolContext })).toBe(thread);
    expect(resolveOpenMailAutoThreadId({ to: "email:inb_1/ada@example.com", toolContext })).toBe(thread);
    expect(resolveOpenMailAutoThreadId({ to: "sam@example.com", toolContext })).toBeUndefined();
    expect(resolveOpenMailAutoThreadId({ to: "ada@example.com", toolContext: {} })).toBeUndefined();
  });

  it("matches a prefixed target to the current sender", () => {
    const toolContext = buildOpenMailToolContext({
      context: { To: "openmail:ada@example.com", MessageThreadId: thread },
    });
    expect(sameOpenMailCorrespondent("mail:ada@example.com", toolContext)).toBe(true);
    expect(sameOpenMailCorrespondent("sam@example.com", toolContext)).toBe(false);
  });
});
