// Message-tool sends don't carry the email thread unless we copy it onto the
// tool context and hand it back for the same correspondent. A send to a
// different address starts a new thread.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type OpenMailThreadContext = {
  To?: string;
  MessageThreadId?: string | number;
};

export type OpenMailToolContext = {
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentThreadTs?: string;
  hasRepliedRef?: { value: boolean };
};

/** Email address from an OpenClaw target, including `openmail:` and pod peer ids. */
export function emailTarget(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim().replace(/^(openmail|email|mail):/i, "").trim();
  const slash = value.lastIndexOf("/");
  if (slash >= 0) value = value.slice(slash + 1);
  value = value.toLowerCase();
  return EMAIL_RE.test(value) ? value : undefined;
}

export function buildOpenMailToolContext(params: {
  context: OpenMailThreadContext;
  hasRepliedRef?: { value: boolean };
}): OpenMailToolContext {
  const to = typeof params.context.To === "string" ? params.context.To : undefined;
  const thread = params.context.MessageThreadId;
  const currentThreadTs =
    thread === undefined || thread === null || String(thread).trim() === ""
      ? undefined
      : String(thread);
  return {
    ...(to ? { currentChannelId: to, currentMessagingTarget: to } : {}),
    ...(currentThreadTs ? { currentThreadTs } : {}),
    ...(params.hasRepliedRef ? { hasRepliedRef: params.hasRepliedRef } : {}),
  };
}

/**
 * Thread to continue, or undefined so the send starts a new thread.
 * Only the correspondent of the current turn inherits it.
 */
export function resolveOpenMailAutoThreadId(params: {
  to: string;
  toolContext?: OpenMailToolContext;
}): string | undefined {
  const thread = params.toolContext?.currentThreadTs?.trim();
  if (!thread) return undefined;
  const target = emailTarget(params.to);
  const current =
    emailTarget(params.toolContext?.currentMessagingTarget) ??
    emailTarget(params.toolContext?.currentChannelId);
  if (!target || !current || target !== current) return undefined;
  return thread;
}

export function sameOpenMailCorrespondent(target: string, toolContext: OpenMailToolContext): boolean {
  const address = emailTarget(target);
  if (!address) return false;
  const current = emailTarget(toolContext.currentMessagingTarget) ?? emailTarget(toolContext.currentChannelId);
  return address === current;
}
