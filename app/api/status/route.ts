import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

import { publicStatus } from "@/lib/config";
import { dashboardAuthError } from "@/lib/dashboard-auth";
import { getJobCount } from "@/lib/jobs";
import { getStore } from "@/lib/store";
import { replyUrl } from "@/lib/cursor";
import { listSlackInstalls } from "@/lib/slack-install";

export async function GET(request: Request) {
  // Anonymous callers get configuration flags only: no chats, workspaces,
  // bot identities or job counts, and no store reads.
  if (dashboardAuthError(request)) {
    return NextResponse.json({
      ...publicStatus(),
      replyUrl: replyUrl(),
    });
  }

  try {
    const [store, jobCount] = await Promise.all([getStore(), getJobCount()]);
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
          }
        : null,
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
