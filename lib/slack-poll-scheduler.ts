import { getConfig } from "@/lib/config";

const LEGACY_MINUTE_SCHEDULE_ID = "relay-slack-poll-minute";
const CATCHUP_SCHEDULE_ID = "relay-slack-poll-catchup";

function qstashToken() {
  return process.env.QSTASH_TOKEN?.trim() || "";
}

async function qstashClient() {
  const token = qstashToken();
  if (!token) return null;
  const { Client } = await import("@upstash/qstash");
  return new Client({ token });
}

/** Delete legacy QStash minute poll schedule on deploy (idempotent). */
export async function disableSlackPollSchedule() {
  const client = await qstashClient();
  if (!client) return;

  try {
    await client.schedules.delete(LEGACY_MINUTE_SCHEDULE_ID);
    console.info("[relay] Disabled legacy QStash Slack poll schedule");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not found") || message.includes("404")) {
      console.info("[relay] Legacy QStash Slack poll schedule already absent");
      return;
    }
    throw error;
  }
}

/**
 * Sparse tagged-message catch-up when Slack Events API is delayed or drops
 * `app_mention`. Five minutes, not every minute — Events remain primary.
 */
export async function ensureSlackPollCatchupSchedule() {
  const client = await qstashClient();
  if (!client) return;
  const { publicUrl } = getConfig();
  if (!publicUrl) {
    console.warn("[relay] Skip Slack poll catch-up schedule: PUBLIC_URL unset");
    return;
  }

  await disableSlackPollSchedule();

  const secret = process.env.CRON_SECRET?.trim();
  const headers: Record<string, string> = {};
  if (secret) headers.Authorization = `Bearer ${secret}`;

  await client.schedules.create({
    destination: `${publicUrl}/api/slack/poll`,
    cron: "*/5 * * * *",
    method: "GET",
    scheduleId: CATCHUP_SCHEDULE_ID,
    headers,
  });
  console.info("[relay] Ensured QStash Slack tagged-message catch-up every 5 min");
}
