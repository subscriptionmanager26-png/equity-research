import { ingestJob } from "@/lib/relay";
import { getConfig } from "@/lib/config";
import {
  getJob,
  getSlackThread,
  markSlackMessageProcessed,
  releaseSlackMessageProcessed,
  rememberSlackThread,
} from "@/lib/jobs";
import { slackInboundDedupeKey } from "@/lib/slack-dedupe";
import {
  attachmentsFromSlackEvent,
  enrichSlackThreadTs,
  fetchThreadContext,
  getSlackBotIdentity,
  isSlackBotMessage,
  mentionedSlackUserIds,
  slackEventPlainText,
  slackMessageIsAddressed,
  ackSlackWorking,
  sendSlackMessage,
  shouldIgnoreSlackSubtype,
  stripSlackMentions,
  type SlackTeamContext,
} from "@/lib/slack";
import {
  ingestIntentFromResult,
  recordSlackIngest,
} from "@/lib/slack-ingest";
import { getSlackInstall } from "@/lib/slack-install";
import type { SlackInboundEvent } from "@/lib/types";

export const RELAY_SLACK_METADATA_TYPE = "relay_delivery";

export function isSlackThreadReply(event: {
  ts: string;
  thread_ts?: string;
}) {
  return Boolean(event.thread_ts && event.thread_ts !== event.ts);
}

export function isRelaySlackOutbound(event: {
  metadata?: { event_type?: string };
  bot_id?: string;
}) {
  if (event.metadata?.event_type === RELAY_SLACK_METADATA_TYPE) return true;
  if (event.bot_id) return true;
  return false;
}

export function isSlackBotDirectMessage(channelType?: string) {
  return channelType === "im" || channelType === "mpim";
}

export function classifySlackEvent(input: {
  type: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  channelId?: string;
  channelType?: string;
  trackedThread: boolean;
  relayOutbound?: boolean;
  mentionUserId?: string;
  mentionUserIds?: string[];
}) {
  if (input.relayOutbound) return "ignore" as const;
  if (input.type !== "app_mention" && input.type !== "message") {
    return "ignore" as const;
  }
  // Channels require @pocketedge / app_mention. DMs to the bot are always addressed.
  const addressed = slackMessageIsAddressed({
    type: input.type,
    text: input.text,
    channelId: input.channelId,
    channelType: input.channelType,
    mentionUserId: input.mentionUserId,
    mentionUserIds: input.mentionUserIds,
  });
  if (!addressed) return "ignore" as const;
  if (isSlackThreadReply(input) && input.trackedThread) {
    return "follow_up" as const;
  }
  return "mention" as const;
}

async function resolveTrackedThread(channelId: string, threadTs: string) {
  // Prefer the Slack thread index — avoid scanning the full recent-jobs list.
  return getSlackThread(channelId, threadTs);
}

async function resolveSlackTeamContext(
  event: SlackInboundEvent,
  options?: SlackTeamContext,
): Promise<Required<Pick<SlackTeamContext, "teamId">> & SlackTeamContext> {
  const teamId = options?.teamId ?? event.team ?? "";
  const text = slackEventPlainText(event);
  const mentioned = mentionedSlackUserIds(text);
  const mentionUserIds: string[] = [];
  const push = (id?: string) => {
    if (id && !mentionUserIds.includes(id)) mentionUserIds.push(id);
  };
  push(options?.mentionUserId);
  push(getConfig().slackMentionUserId);

  // Env bot token is the Events API actor. Prefer it over a stale OAuth install
  // whose botUserId no longer matches <@U…> after Slack strips @pocketedge.
  const envBot = await getSlackBotIdentity(undefined, {
    mentionedUserIds: mentioned,
  }).catch((error) => {
    console.error("[relay] Slack env bot identity lookup failed", error);
    return null;
  });
  push(envBot?.userId);

  if (teamId) {
    try {
      const install = await getSlackInstall(teamId);
      push(install?.botUserId);
    } catch (error) {
      console.error("[relay] Slack install lookup failed", error);
    }
  }

  const matched = mentionUserIds.find((id) => mentioned.includes(id));
  return {
    teamId,
    mentionUserId: matched ?? mentionUserIds[0],
    mentionUserIds,
  };
}

type SlackHandleResult = {
  ignored?: boolean;
  reason?: string;
  jobId?: string;
  error?: string;
  followUp?: boolean;
};

async function noteSlackIngest(
  event: SlackInboundEvent,
  ctx: SlackTeamContext,
  result: SlackHandleResult,
  classified?: string,
) {
  const text = slackEventPlainText(event);
  await recordSlackIngest({
    at: new Date().toISOString(),
    eventType: event.type,
    channel: event.channel ?? "",
    channelType: event.channel_type,
    textPreview: text.slice(0, 120),
    mentionedIds: mentionedSlackUserIds(text),
    resolvedBotId: ctx.mentionUserId,
    candidateIds: ctx.mentionUserIds ?? [],
    intent: ingestIntentFromResult(result, classified),
    reason: result.reason ?? result.error,
    jobId: result.jobId,
  }).catch((error) => {
    console.error("[relay] Slack ingest log failed", error);
  });
}

export async function handleSlackEvent(
  event: SlackInboundEvent,
  options?: SlackTeamContext,
) {
  const ctx = await resolveSlackTeamContext(event, options);
  const finish = async (
    result: SlackHandleResult,
    classified?: string,
    loggedEvent: SlackInboundEvent = event,
  ) => {
    await noteSlackIngest(loggedEvent, ctx, result, classified);
    return result;
  };

  if (event.type !== "app_mention" && event.type !== "message") {
    return finish({ ignored: true, reason: event.type });
  }
  if (shouldIgnoreSlackSubtype(event.subtype)) {
    return finish({ ignored: true, reason: event.subtype ?? "subtype" });
  }
  if (isRelaySlackOutbound(event)) {
    return finish({ ignored: true, reason: "relay_outbound" });
  }
  const teamId = ctx.teamId || event.team || "";

  const enriched = await enrichSlackThreadTs(event, teamId || undefined);
  const threadTs = isSlackThreadReply(enriched) ? enriched.thread_ts : undefined;
  const tracked = threadTs
    ? await resolveTrackedThread(enriched.channel, threadTs)
    : undefined;
  const intent = classifySlackEvent({
    type: enriched.type,
    text: slackEventPlainText(enriched),
    ts: enriched.ts,
    thread_ts: enriched.thread_ts,
    channelId: enriched.channel,
    channelType: enriched.channel_type,
    trackedThread: Boolean(tracked),
    relayOutbound: false,
    mentionUserId: ctx.mentionUserId,
    mentionUserIds: ctx.mentionUserIds,
  });

  if (intent === "ignore") {
    console.info(
      `[relay] Slack event ignored (${enriched.channel}${enriched.channel_type ? `:${enriched.channel_type}` : ""}): not_pocketedge — ${(enriched.text ?? "").slice(0, 80)}`,
    );
    return finish(
      { ignored: true, reason: "not_pocketedge" },
      intent,
      enriched,
    );
  }

  // Claim only after we intend to act. Otherwise a channel `message` event that
  // looks unaddressed (Slack often strips the @name from <@U…>) burns the
  // channel:ts key and the later `app_mention` for the same message is dropped.
  const dedupeKey = slackInboundDedupeKey(
    enriched.channel,
    enriched.ts,
    teamId || undefined,
  );
  if (!(await markSlackMessageProcessed(dedupeKey))) {
    return finish(
      { ignored: true, reason: "duplicate_message" },
      intent,
      enriched,
    );
  }

  const result =
    intent === "follow_up"
      ? await handleThreadMessage(enriched, ctx)
      : await handleMention(enriched, ctx);
  if (result && "error" in result && result.error) {
    await releaseSlackMessageProcessed(dedupeKey).catch((error) => {
      console.error("[relay] Slack message claim release failed", error);
    });
  }
  return finish(result, intent, enriched);
}

async function handleMention(
  event: SlackInboundEvent,
  ctx: SlackTeamContext & { teamId: string },
) {
  const bot = await getSlackBotIdentity(ctx.teamId || undefined).catch((error) => {
    console.error("[relay] Slack bot identity lookup failed", error);
    return null;
  });
  if (bot && isSlackBotMessage(event, bot.userId)) {
    return { ignored: true, reason: "bot_message" };
  }

  const threadTs = event.thread_ts ?? event.ts;
  const text = stripSlackMentions(event.text ?? "");
  const files = attachmentsFromSlackEvent(event);
  if (files.length > 0 && !getConfig().publicUrl) {
    console.info(
      "[relay] Slack attachment will be inlined for Cursor (no PUBLIC_URL set)",
    );
  }

  if (!text && files.length === 0) {
    await sendSlackMessage({
      channelId: event.channel,
      threadTs,
      teamId: ctx.teamId || undefined,
      text: "Mention @pocketedge with a question, or attach a file in the same message.",
    }).catch(() => undefined);
    return { ignored: true, reason: "empty" };
  }

  const prompt =
    text ||
    `Process the attached file${files.length === 1 ? "" : "s"} and follow any implied request.`;

  await rememberSlackThread({
    channelId: event.channel,
    threadTs,
  });

  await ackSlackWorking(event.channel, event.ts, ctx.teamId || undefined).catch(
    (error) => {
    console.error("[relay] Slack working reaction failed", error);
  },
  );

  const threadContext = await fetchThreadContext({
    channelId: event.channel,
    threadTs,
    excludeTs: event.ts,
    teamId: ctx.teamId || undefined,
    channelType: event.channel_type,
  });

  const tracked = await resolveTrackedThread(event.channel, threadTs);
  const prior = tracked?.lastJobId ? await getJob(tracked.lastJobId) : undefined;

  try {
    const job = await ingestJob({
      source: "slack",
      prompt,
      threadContext,
      displayName: event.user ? `Slack user ${event.user}` : "Slack user",
      username: event.user,
      slackChannelId: event.channel,
      slackThreadTs: threadTs,
      slackTeamId: ctx.teamId || undefined,
      slackUserId: event.user,
      slackMessageTs: event.ts,
      files,
      followUpAgentId: prior?.cursorAgentId ?? prior?.followUpAgentId,
      cursorTokenSlot: prior?.cursorTokenSlot,
    });
    if (!job?.id) {
      throw new Error("Relay failed to save the job");
    }
    return { jobId: job.id };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Dispatch failed";
    await sendSlackMessage({
      channelId: event.channel,
      threadTs,
      teamId: ctx.teamId || undefined,
      text: `Something went wrong in Relay (job bookkeeping): ${detail}`,
    }).catch(() => undefined);
    return { error: detail };
  }
}

async function handleThreadMessage(
  event: SlackInboundEvent,
  ctx: SlackTeamContext & { teamId: string },
) {
  if (shouldIgnoreSlackSubtype(event.subtype)) {
    return { ignored: true, reason: event.subtype ?? "subtype" };
  }

  const bot = await getSlackBotIdentity(ctx.teamId || undefined).catch((error) => {
    console.error("[relay] Slack bot identity lookup failed", error);
    return null;
  });
  if (bot && isSlackBotMessage(event, bot.userId)) {
    return { ignored: true, reason: "bot_message" };
  }

  const threadTs = event.thread_ts;
  if (!threadTs || threadTs === event.ts) {
    return { ignored: true, reason: "not_thread_reply" };
  }

  const tracked = await resolveTrackedThread(event.channel, threadTs);
  if (!tracked) {
    return { ignored: true, reason: "untracked_thread" };
  }

  const text = stripSlackMentions(event.text ?? "").trim();
  const files = attachmentsFromSlackEvent(event);
  if (!text && files.length === 0) {
    return { ignored: true, reason: "empty" };
  }

  const prompt =
    text ||
    `Process the attached file${files.length === 1 ? "" : "s"} and follow any implied request.`;

  await ackSlackWorking(event.channel, event.ts, ctx.teamId || undefined).catch(
    (error) => {
    console.error("[relay] Slack working reaction failed", error);
  },
  );

  const threadContext = await fetchThreadContext({
    channelId: event.channel,
    threadTs,
    excludeTs: event.ts,
    teamId: ctx.teamId || undefined,
    channelType: event.channel_type,
  });

  try {
    const prior = tracked.lastJobId ? await getJob(tracked.lastJobId) : undefined;
    const job = await ingestJob({
      source: "slack",
      prompt,
      threadContext,
      displayName: event.user ? `Slack user ${event.user}` : "Slack user",
      username: event.user,
      slackChannelId: event.channel,
      slackThreadTs: threadTs,
      slackTeamId: ctx.teamId || undefined,
      slackUserId: event.user,
      slackMessageTs: event.ts,
      files,
      followUpAgentId: prior?.cursorAgentId ?? prior?.followUpAgentId,
      cursorTokenSlot: prior?.cursorTokenSlot,
    });
    if (!job?.id) {
      throw new Error("Relay failed to save the job");
    }
    return { jobId: job.id, followUp: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Dispatch failed";
    await sendSlackMessage({
      channelId: event.channel,
      threadTs,
      teamId: ctx.teamId || undefined,
      text: `Something went wrong in Relay (job bookkeeping): ${detail}`,
    }).catch(() => undefined);
    return { error: detail };
  }
}
