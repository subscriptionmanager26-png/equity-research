import crypto from "node:crypto";

import { WebClient } from "@slack/web-api";

import { markdownToSlackMrkdwn } from "@/lib/chat-markup";
import { getConfig } from "@/lib/config";
import { markSlackMessageProcessed } from "@/lib/jobs";
import { getSlackInstall, getSlackInstallBotToken } from "@/lib/slack-install";
import { parseThreadTsFromPermalink } from "@/lib/slack-search";
import { updateStore } from "@/lib/store";
import type { JobFile, SlackInboundEvent } from "@/lib/types";

let botClient: WebClient | undefined;
let userClient: WebClient | undefined;
const teamReplyClients = new Map<string, WebClient>();
const teamReadClients = new Map<string, WebClient>();

export type SlackTeamContext = {
  teamId?: string;
  mentionUserId?: string;
  mentionUserIds?: string[];
};

async function resolveSlackReplyClient(teamId?: string) {
  if (teamId) {
    const token = await getSlackInstallBotToken(teamId);
    if (token) {
      let client = teamReplyClients.get(teamId);
      if (!client) {
        client = new WebClient(token);
        teamReplyClients.set(teamId, client);
      }
      return client;
    }
  }
  return getSlackReplyClient();
}

async function resolveSlackReadClient(teamId?: string, channelType?: string) {
  const cfg = getConfig();
  const botDm = channelType === "im" || channelType === "mpim";

  if (teamId) {
    const token = await getSlackInstallBotToken(teamId);
    if (token) {
      let client = teamReadClients.get(teamId);
      if (!client) {
        client = new WebClient(token);
        teamReadClients.set(teamId, client);
      }
      return client;
    }
  }

  // Bot DMs and Events API traffic must use the bot token — the user token
  // cannot read another member's 1:1 with the app (channel_not_found).
  if ((botDm || teamId) && cfg.slackBotToken) {
    botClient ??= new WebClient(cfg.slackBotToken);
    return botClient;
  }

  return getSlackReadClient();
}

export function getSlackAuthToken() {
  const { slackUserToken, slackBotToken } = getConfig();
  const token = slackUserToken || slackBotToken;
  if (!token) {
    throw new Error("Set SLACK_USER_TOKEN or SLACK_BOT_TOKEN");
  }
  return token;
}

/**
 * Tokens to try for private file download. Bot DMs / Events API files need the
 * bot token first — user-token-first auth often 403s on files.slack.com.
 */
export async function getSlackFileDownloadTokens(teamId?: string) {
  const cfg = getConfig();
  const tokens: string[] = [];
  const push = (token?: string) => {
    const value = token?.trim();
    if (value && !tokens.includes(value)) tokens.push(value);
  };

  if (teamId) {
    try {
      const installToken = await getSlackInstallBotToken(teamId);
      push(installToken);
    } catch {
      // Redis/install lookup optional
    }
  }
  push(cfg.slackBotToken);
  push(cfg.slackUserToken);
  if (!tokens.length) {
    throw new Error("Set SLACK_BOT_TOKEN or SLACK_USER_TOKEN");
  }
  return tokens;
}

/** Fetch Slack private file URLs, keeping auth across files.slack.com redirects. */
export async function fetchSlackPrivateFile(url: string, token: string) {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    const slackHost = /(?:^|\.)slack\.com$/i.test(new URL(current).hostname);
    const response = await fetch(current, {
      headers: slackHost ? { Authorization: `Bearer ${token}` } : undefined,
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return response;
      current = new URL(location, current).toString();
      continue;
    }
    return response;
  }
  throw new Error("Too many redirects downloading Slack file");
}

/** Read/search/history — prefer user token when available. */
export function getSlackReadClient() {
  const cfg = getConfig();
  if (cfg.slackUserToken) {
    userClient ??= new WebClient(cfg.slackUserToken);
    return userClient;
  }
  if (cfg.slackBotToken) {
    botClient ??= new WebClient(cfg.slackBotToken);
    return botClient;
  }
  throw new Error("Set SLACK_USER_TOKEN or SLACK_BOT_TOKEN");
}

/** Outbound replies, reactions, uploads — prefer bot token when available. */
export function getSlackReplyClient() {
  const cfg = getConfig();
  if (cfg.slackBotToken) {
    botClient ??= new WebClient(cfg.slackBotToken);
    return botClient;
  }
  if (cfg.slackUserToken) {
    userClient ??= new WebClient(cfg.slackUserToken);
    return userClient;
  }
  throw new Error("Set SLACK_USER_TOKEN or SLACK_BOT_TOKEN");
}

export function getSlackClient() {
  return getSlackReadClient();
}

export function relayActorLabel() {
  const { slackTriggerWord } = getConfig();
  return `@${slackTriggerWord}`;
}

export function isSlackPublicChannel(input: {
  channelId?: string;
  channelType?: string;
}) {
  if (input.channelType === "im" || input.channelType === "mpim") return false;
  if (input.channelId?.startsWith("D")) return false;
  return Boolean(input.channelId);
}

/** Bot 1:1 or group DM — Events API `message.im` / `message.mpim`, or channel id `D…`. */
export function isSlackDirectMessage(input: {
  channelId?: string;
  channelType?: string;
}) {
  if (input.channelType === "im" || input.channelType === "mpim") return true;
  return Boolean(input.channelId?.startsWith("D"));
}

/** Slack user IDs mentioned as `<@U…>` in mrkdwn. */
export function mentionedSlackUserIds(text: string) {
  const ids: string[] = [];
  const re = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text ?? ""))) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

function uniqueIds(ids: Array<string | undefined>) {
  const out: string[] = [];
  for (const id of ids) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Flatten event.text + Block Kit user mentions so `<@U…>` matching still works. */
export function slackEventPlainText(event: {
  text?: string;
  blocks?: unknown;
}) {
  const chunks: string[] = [];
  if (event.text) chunks.push(event.text);
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.user_id === "string") chunks.push(`<@${rec.user_id}>`);
    if (typeof rec.text === "string") chunks.push(rec.text);
    if (Array.isArray(rec.elements)) rec.elements.forEach(visit);
    if (Array.isArray(rec.blocks)) rec.blocks.forEach(visit);
  };
  visit(event.blocks);
  return chunks.join(" ");
}

/** Bot @mention or @trigger-word — required for shared channels. */
export function explicitlyMentionsRelay(
  text: string,
  options?: { mentionUserId?: string; mentionUserIds?: string[] },
) {
  const cfg = getConfig();
  const body = text ?? "";
  const ids = uniqueIds([
    ...(options?.mentionUserIds ?? []),
    options?.mentionUserId,
    cfg.slackMentionUserId,
  ]);
  if (ids.some((id) => body.includes(`<@${id}>`))) {
    return true;
  }
  const word = cfg.slackTriggerWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`<@[A-Z0-9]+\\|[^>]*${word}[^>]*>`, "i").test(body)) {
    return true;
  }
  const stripped = stripSlackMentions(body);
  const head = stripped.slice(0, 80);
  return new RegExp(`^[^\\n]{0,40}@${word}\\b`, "i").test(head);
}

export function messageTriggersRelay(
  text: string,
  options?: { mentionUserId?: string },
) {
  const cfg = getConfig();
  const body = text ?? "";
  const mentionUserId = options?.mentionUserId ?? cfg.slackMentionUserId;
  if (mentionUserId && body.includes(`<@${mentionUserId}>`)) {
    return true;
  }
  if (/<@[A-Z0-9]+\|[^>]*pocketedge[^>]*>/i.test(body)) {
    return true;
  }
  const stripped = stripSlackMentions(body);
  const word = cfg.slackTriggerWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = stripped.slice(0, 80);
  return new RegExp(`^[^\\n]{0,40}@?${word}\\b`, "i").test(head);
}

/**
 * Wake on app_mention, an explicit @pocketedge / <@bot> tag, or any DM to the bot.
 * Shared channels still require a tag so group chatter is not treated as a question.
 */
export function slackMessageIsAddressed(input: {
  type: string;
  text?: string;
  channelId?: string;
  channelType?: string;
  mentionUserId?: string;
  mentionUserIds?: string[];
}) {
  if (input.type === "app_mention") return true;
  if (isSlackDirectMessage(input)) return true;
  return explicitlyMentionsRelay(input.text ?? "", {
    mentionUserId: input.mentionUserId,
    mentionUserIds: input.mentionUserIds,
  });
}

async function loadSlackIdentity(
  client: WebClient,
  cacheKey: "slackBot" | "slackHuman",
  options?: { mentionedUserIds?: string[] },
) {
  const store = await (await import("@/lib/store")).getStore();
  const cached = store[cacheKey];
  const cfg = getConfig();
  const expectedBotId =
    cacheKey === "slackBot" && cfg.slackMentionUserId
      ? cfg.slackMentionUserId
      : undefined;
  const mentioned = options?.mentionedUserIds ?? [];
  const cacheMatchesMessage =
    !mentioned.length || (cached?.userId ? mentioned.includes(cached.userId) : false);
  if (
    cached?.userId &&
    cacheMatchesMessage &&
    (!expectedBotId || cached.userId === expectedBotId)
  ) {
    return cached;
  }

  const result = await client.auth.test();
  if (!result.ok || !result.user_id) {
    throw new Error("Slack auth.test failed");
  }
  const identity = {
    id: result.user_id,
    userId: result.user_id,
    teamId: result.team_id,
    name: result.user,
    checkedAt: new Date().toISOString(),
  };
  await updateStore((data) => {
    data[cacheKey] = identity;
  });
  return identity;
}

/** Relay's outbound Slack identity (bot when SLACK_BOT_TOKEN is set). */
export async function getSlackBotIdentity(
  teamId?: string,
  options?: { mentionedUserIds?: string[] },
) {
  if (teamId) {
    const install = await getSlackInstall(teamId);
    const mentioned = options?.mentionedUserIds ?? [];
    if (
      install?.botUserId &&
      (!mentioned.length || mentioned.includes(install.botUserId))
    ) {
      return {
        id: install.botUserId,
        userId: install.botUserId,
        teamId: install.teamId,
        name: install.teamName,
        checkedAt: install.installedAt,
      };
    }
  }
  return loadSlackIdentity(getSlackReplyClient(), "slackBot", options);
}

/** Human workspace user for poll ownership checks (user token). */
export async function getSlackHumanIdentity() {
  const cfg = getConfig();
  if (!cfg.slackUserToken) return getSlackBotIdentity();
  return loadSlackIdentity(getSlackReadClient(), "slackHuman");
}

export function verifySlackSignature(input: {
  signingSecret: string;
  timestamp: string;
  rawBody: string;
  signature: string;
}) {
  const fiveMinutes = 60 * 5;
  if (Math.abs(Date.now() / 1000 - Number(input.timestamp)) > fiveMinutes) {
    return false;
  }
  const base = `v0:${input.timestamp}:${input.rawBody}`;
  const digest = crypto
    .createHmac("sha256", input.signingSecret)
    .update(base)
    .digest("hex");
  const expected = `v0=${digest}`;
  const left = Buffer.from(expected);
  const right = Buffer.from(input.signature);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function stripSlackMentions(text: string) {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/<#[A-Z0-9]+\|[^>]+>/g, "")
    .replace(/<#[A-Z0-9]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function attachmentsFromSlackEvent(
  event: SlackInboundEvent,
): JobFile[] {
  const files: JobFile[] = [];
  for (const file of event.files ?? []) {
    if (!file) continue;
    const fileId = file.id ?? file.name;
    if (!fileId) continue;
    files.push({
      fileId,
      name: file.name ?? "attachment",
      mime: file.mimetype,
      size: file.size,
      url: file.url_private_download,
    });
  }
  return files;
}

export async function resolveSlackThreadAnchor(
  channelId: string,
  messageTs: string,
  teamId?: string,
  channelType?: string,
) {
  const result = await (
    await resolveSlackReadClient(teamId, channelType)
  ).conversations.replies({
    channel: channelId,
    ts: messageTs,
    limit: 1,
    inclusive: true,
  });
  if (!result.ok || !result.messages?.length) return undefined;
  const parent = result.messages[0]?.ts;
  if (!parent || parent === messageTs) return undefined;
  return parent;
}

export async function enrichSlackThreadTs(
  event: SlackInboundEvent,
  teamId?: string,
): Promise<SlackInboundEvent> {
  if (event.thread_ts && event.thread_ts !== event.ts) return event;
  if (event.channel_type === "im" || event.channel_type === "mpim") {
    return event;
  }

  const fromPermalink = parseThreadTsFromPermalink(event.permalink);
  if (fromPermalink && fromPermalink !== event.ts) {
    return { ...event, thread_ts: fromPermalink };
  }

  const anchor = await resolveSlackThreadAnchor(
    event.channel,
    event.ts,
    teamId ?? event.team,
    event.channel_type,
  ).catch(() => undefined);
  if (anchor && anchor !== event.ts) {
    return { ...event, thread_ts: anchor };
  }
  return event;
}

export async function fetchThreadContext(input: {
  channelId: string;
  threadTs: string;
  excludeTs?: string;
  limit?: number;
  teamId?: string;
  channelType?: string;
}) {
  try {
    const result = await (
      await resolveSlackReadClient(input.teamId, input.channelType)
    ).conversations.replies({
      channel: input.channelId,
      ts: input.threadTs,
      limit: input.limit ?? 50,
    });
    if (!result.ok || !result.messages?.length) return "";

    const bot = await getSlackBotIdentity(input.teamId).catch(() => null);
    const lines: string[] = [];
    for (const message of result.messages) {
      if (message.ts === input.excludeTs) continue;
      const text = stripSlackMentions(message.text ?? "").trim();
      if (!text) continue;
      const speaker =
        bot && message.user === bot.userId
          ? relayActorLabel()
          : message.user
            ? `User ${message.user}`
            : "Someone";
      lines.push(`${speaker}: ${text}`);
    }
    return lines.join("\n");
  } catch (error) {
    // History lookup must not drop the inbound job (missing scope, not_in_channel, decrypt).
    console.error("[relay] Slack thread context fetch failed", error);
    return "";
  }
}

export async function sendSlackMessage(input: {
  channelId: string;
  text: string;
  threadTs?: string;
  teamId?: string;
}) {
  const client = await resolveSlackReplyClient(input.teamId);
  const chunks = splitSlackText(markdownToSlackMrkdwn(input.text) || input.text);
  let lastTs: string | undefined;
  for (const chunk of chunks) {
    const thread = input.threadTs ? { thread_ts: input.threadTs } : {};
    let result = await client.chat.postMessage({
      channel: input.channelId,
      text: chunk,
      mrkdwn: true,
      metadata: {
        event_type: "relay_delivery",
        event_payload: { app: "relay" },
      },
      ...thread,
    });
    if (!result.ok && String(result.error ?? "").includes("metadata")) {
      result = await client.chat.postMessage({
        channel: input.channelId,
        text: chunk,
        mrkdwn: true,
        ...thread,
      });
    }
    if (!result.ok) {
      throw new Error(result.error ?? "Slack chat.postMessage failed");
    }
    lastTs = result.ts;
    if (lastTs) {
      await markSlackMessageProcessed(`${input.channelId}:${lastTs}`).catch(
        () => undefined,
      );
    }
  }
  return lastTs;
}

const SLACK_WORKING_REACTION = "eyes";
const SLACK_DONE_REACTION = "thumbsup";

export async function addSlackReaction(input: {
  channelId: string;
  timestamp: string;
  name: string;
  teamId?: string;
}) {
  const result = await (await resolveSlackReplyClient(input.teamId)).reactions.add({
    channel: input.channelId,
    timestamp: input.timestamp,
    name: input.name,
  });
  if (result.ok || result.error === "already_reacted") return;
  throw new Error(result.error ?? "Slack reactions.add failed");
}

export async function removeSlackReaction(input: {
  channelId: string;
  timestamp: string;
  name: string;
  teamId?: string;
}) {
  const result = await (
    await resolveSlackReplyClient(input.teamId)
  ).reactions.remove({
    channel: input.channelId,
    timestamp: input.timestamp,
    name: input.name,
  });
  if (result.ok || result.error === "no_reaction") return;
  throw new Error(result.error ?? "Slack reactions.remove failed");
}

/** 👀 — picked up, still working. */
export async function ackSlackWorking(
  channelId: string,
  timestamp?: string,
  teamId?: string,
) {
  if (!timestamp) return;
  await addSlackReaction({
    channelId,
    timestamp,
    name: SLACK_WORKING_REACTION,
    teamId,
  });
}

/** Swap 👀 for 👍 when the Cursor answer is posted. */
export async function ackSlackDone(
  channelId: string,
  timestamp?: string,
  teamId?: string,
) {
  if (!timestamp) return;
  await removeSlackReaction({
    channelId,
    timestamp,
    name: SLACK_WORKING_REACTION,
    teamId,
  }).catch(() => undefined);
  await addSlackReaction({
    channelId,
    timestamp,
    name: SLACK_DONE_REACTION,
    teamId,
  });
}

export function slackUploadErrorDetail(error: unknown, fileName: string) {
  const data =
    error &&
    typeof error === "object" &&
    "data" in error &&
    error.data &&
    typeof error.data === "object"
      ? (error.data as { error?: string; needed?: string })
      : undefined;
  if (data?.error === "missing_scope" && data.needed?.includes("files")) {
    return `${fileName}: Slack bot needs files:write (and files:read) — add under OAuth & Permissions → Bot Token Scopes, then reinstall the app.`;
  }
  return error instanceof Error ? error.message : "upload failed";
}

export async function sendSlackFile(input: {
  channelId: string;
  name: string;
  bytes: Uint8Array;
  mime?: string;
  threadTs: string;
  title?: string;
  teamId?: string;
}) {
  const copy = new Uint8Array(input.bytes.byteLength);
  copy.set(input.bytes);
  const result = await (await resolveSlackReplyClient(input.teamId)).filesUploadV2({
    channel_id: input.channelId,
    thread_ts: input.threadTs,
    filename: input.name,
    title: input.title ?? input.name,
    file: Buffer.from(copy),
  });
  if (!result.ok) {
    const detail =
      "error" in result && typeof result.error === "string"
        ? result.error
        : "Slack files.upload failed";
    throw new Error(detail);
  }
}

function splitSlackText(text: string, limit = 3900): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function isSlackBotMessage(
  event: SlackInboundEvent,
  botUserId?: string,
) {
  if (event.bot_id) return true;
  // User-token mode posts as the human; only real bot_id traffic is bot traffic.
  if (getConfig().slackReplyAsUser) return false;
  if (getConfig().slackReplyAsBot && botUserId && event.user === botUserId) {
    return true;
  }
  return false;
}

export function shouldIgnoreSlackSubtype(subtype?: string) {
  if (!subtype) return false;
  return !["file_share", "thread_broadcast"].includes(subtype);
}
