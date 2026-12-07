import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

import { publicStatus } from "@/lib/config";
import { getJobCount } from "@/lib/jobs";
import { getStore } from "@/lib/store";
import { replyUrl } from "@/lib/cursor";
import { listSlackIngest, summarizeSlackIngest } from "@/lib/slack-ingest";
import { listSlackInstalls } from "@/lib/slack-install";

export async function GET() {
  try {
    const [store, jobCount, slackIngest] = await Promise.all([
      getStore(),
      getJobCount(),
      listSlackIngest().catch(() => []),
    ]);
    const status = publicStatus();
    const slackInstalls = await listSlackInstalls().catch(() => []);
    return NextResponse.json({
      ...status,
      replyUrl: replyUrl(),
      slackInstallCount: slackInstalls.length,
      slackInstalls: slackInstalls.map((install) => ({
        teamId: install.teamId,
        teamName: install.teamName,
        installedAt: install.installedAt,
        botUserId: install.botUserId,
      })),
      slackEventsPath: "/api/slack/events",
      bot: store.bot
        ? {
            username: store.bot.username,
            name: store.bot.name,
          }
        : null,
      slackBot: store.slackBot
        ? {
            name: store.slackBot.name,
            userId: store.slackBot.userId,
            checkedAt: store.slackBot.checkedAt,
          }
        : null,
      slackIngest,
      slackIngestSummary: summarizeSlackIngest(slackIngest),
      chats: store.chats.slice(0, 5).map((chat) => ({
        chatId: chat.chatId,
        username: chat.username,
        displayName: chat.displayName,
        lastMessageAt: chat.lastMessageAt,
      })),
      jobCount,
      slackLastPollAt: store.slackLastPollAt ?? null,
      slackPollNextScheduledAt: store.slackPollNextScheduledAt ?? null,
    });
  } catch (error) {
    console.error("[relay] /api/status store read failed", error);
    return NextResponse.json(
      { ...publicStatus(), storeError: "redis_unavailable" },
      { status: 200 },
    );
  }
}
