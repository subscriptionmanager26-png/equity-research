import { noteRedisError } from "@/lib/redis-failover";
import { getRedis, kvEnabled, updateStore } from "@/lib/store";
import type {
  SlackIngestIntent,
  SlackIngestRecord,
  SlackIngestSummary,
} from "@/lib/types";

export const SLACK_INGEST_LIMIT = 100;
const SLACK_INGEST_KEY = "relay:slack-ingest";

/** High-volume noise that would drown the drop log. */
const SKIP_REASONS = new Set([
  "relay_outbound",
  "duplicate_message",
  "bot_message",
  "message_changed",
  "message_deleted",
  "message_replied",
  "channel_join",
  "channel_leave",
  "subtype",
]);

export function shouldRecordSlackIngest(reason?: string) {
  if (!reason) return true;
  return !SKIP_REASONS.has(reason);
}

export function ingestIntentFromResult(
  result: { jobId?: string; error?: string; followUp?: boolean },
  classified?: string,
): SlackIngestIntent {
  if (result.jobId) return classified === "follow_up" ? "follow_up" : "mention";
  if (result.error) return "error";
  return "ignore";
}

/**
 * Count adjacent resolved-bot-id changes in time order.
 * `records` is newest-first (the stored ring).
 */
export function summarizeSlackIngest(
  records: SlackIngestRecord[],
): SlackIngestSummary {
  const chronological = [...records].reverse();
  const resolved = chronological
    .map((row) => row.resolvedBotId)
    .filter((id): id is string => Boolean(id));
  let resolvedBotIdChanges = 0;
  for (let i = 1; i < resolved.length; i += 1) {
    if (resolved[i] !== resolved[i - 1]) resolvedBotIdChanges += 1;
  }
  const uniqueResolvedBotIds = [...new Set(resolved)];
  const uniqueMentionedIds = [
    ...new Set(records.flatMap((row) => row.mentionedIds)),
  ];
  const uniqueCandidateIds = [
    ...new Set(records.flatMap((row) => row.candidateIds)),
  ];
  const byReason: Record<string, number> = {};
  for (const row of records) {
    const key = row.reason || row.intent;
    byReason[key] = (byReason[key] ?? 0) + 1;
  }
  return {
    sampleSize: records.length,
    uniqueResolvedBotIds,
    uniqueResolvedCount: uniqueResolvedBotIds.length,
    resolvedBotIdChanges,
    uniqueMentionedIds,
    uniqueCandidateIds,
    ignoredCount: records.filter((row) => row.intent === "ignore").length,
    capturedCount: records.filter((row) => Boolean(row.jobId)).length,
    byReason,
    currentResolvedBotId: records[0]?.resolvedBotId ?? null,
  };
}

function parseRecord(raw: unknown): SlackIngestRecord | null {
  if (!raw) return null;
  try {
    const value =
      typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    if (!value || typeof value !== "object") return null;
    const row = value as SlackIngestRecord;
    if (typeof row.at !== "string" || typeof row.eventType !== "string") {
      return null;
    }
    return {
      at: row.at,
      eventType: row.eventType,
      channel: typeof row.channel === "string" ? row.channel : "",
      channelType:
        typeof row.channelType === "string" ? row.channelType : undefined,
      textPreview: typeof row.textPreview === "string" ? row.textPreview : "",
      mentionedIds: Array.isArray(row.mentionedIds)
        ? row.mentionedIds.filter((id): id is string => typeof id === "string")
        : [],
      resolvedBotId:
        typeof row.resolvedBotId === "string" ? row.resolvedBotId : undefined,
      candidateIds: Array.isArray(row.candidateIds)
        ? row.candidateIds.filter((id): id is string => typeof id === "string")
        : [],
      intent:
        row.intent === "mention" ||
        row.intent === "follow_up" ||
        row.intent === "error"
          ? row.intent
          : "ignore",
      reason: typeof row.reason === "string" ? row.reason : undefined,
      jobId: typeof row.jobId === "string" ? row.jobId : undefined,
    };
  } catch {
    return null;
  }
}

export async function recordSlackIngest(record: SlackIngestRecord) {
  if (!shouldRecordSlackIngest(record.reason)) return;
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      await redis.lpush(SLACK_INGEST_KEY, JSON.stringify(record));
      await redis.ltrim(SLACK_INGEST_KEY, 0, SLACK_INGEST_LIMIT - 1);
      return;
    } catch (error) {
      if (!noteRedisError(error)) throw error;
      console.error(
        "[relay] Slack ingest Redis write failed; using store contingency",
      );
    }
  }
  await updateStore((data) => {
    data.slackIngest = data.slackIngest ?? [];
    data.slackIngest.unshift(record);
    data.slackIngest = data.slackIngest.slice(0, SLACK_INGEST_LIMIT);
  });
}

export async function listSlackIngest(
  limit = SLACK_INGEST_LIMIT,
): Promise<SlackIngestRecord[]> {
  const cap = Math.max(1, Math.min(limit, SLACK_INGEST_LIMIT));
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      const rows = await redis.lrange<string>(SLACK_INGEST_KEY, 0, cap - 1);
      return (rows ?? []).map(parseRecord).filter((row): row is SlackIngestRecord =>
        Boolean(row),
      );
    } catch (error) {
      if (!noteRedisError(error)) throw error;
      console.error(
        "[relay] Slack ingest Redis read failed; using store contingency",
      );
    }
  }
  const { getStore } = await import("@/lib/store");
  const store = await getStore();
  return (store.slackIngest ?? []).slice(0, cap);
}
