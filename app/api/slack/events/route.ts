import { NextResponse } from "next/server";

import { getConfig } from "@/lib/config";
import { handleSlackEvent } from "@/lib/handle-slack";
import { markSlackEventProcessed, unmarkSlackEventProcessed } from "@/lib/jobs";
import { recordSlackIngest } from "@/lib/slack-ingest";
import { deactivateSlackInstall } from "@/lib/slack-install";
import { verifySlackSignature } from "@/lib/slack";
import type { SlackInboundEvent } from "@/lib/types";

/** Thin ingress: verify, claim, enqueue — Cursor work runs in /api/jobs/dispatch. */
export const runtime = "nodejs";
export const maxDuration = 10;

export async function POST(request: Request) {
  const cfg = getConfig();
  const rawBody = await request.text();
  let payload: {
    type?: string;
    challenge?: string;
    team_id?: string;
    event?: SlackInboundEvent;
    event_id?: string;
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (payload.type === "url_verification") {
    return NextResponse.json({ challenge: payload.challenge });
  }

  if (cfg.slackSigningSecret) {
    const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
    const signature = request.headers.get("x-slack-signature") ?? "";
    if (
      !verifySlackSignature({
        signingSecret: cfg.slackSigningSecret,
        timestamp,
        rawBody,
        signature,
      })
    ) {
      await recordSlackIngest({
        at: new Date().toISOString(),
        eventType: payload.type ?? "unsigned",
        channel: payload.event?.channel ?? "",
        channelType: payload.event?.channel_type,
        textPreview: "",
        mentionedIds: [],
        candidateIds: [],
        intent: "ignore",
        reason: "invalid_signature",
      }).catch((error) => {
        console.error("[relay] Slack ingest log failed", error);
      });
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
  }

  const teamId = payload.team_id;

  if (payload.event?.type === "app_uninstalled" && teamId) {
    await deactivateSlackInstall(teamId).catch((error) => {
      console.error("[relay] Slack app_uninstalled cleanup failed", error);
    });
    return NextResponse.json({ ok: true });
  }

  if (payload.event) {
    if (payload.event_id) {
      let fresh = true;
      try {
        fresh = await markSlackEventProcessed(payload.event_id);
      } catch (error) {
        // Never drop an inbound Slack message because dedupe storage is down.
        console.error("[relay] Slack event dedupe failed; processing anyway", error);
        fresh = true;
      }
      if (!fresh) {
        return NextResponse.json({ ok: true, duplicate: true });
      }
    }
    const event = { ...payload.event, team: teamId ?? payload.event.team };
    console.info(
      `[relay] Slack event ${event.type} channel=${event.channel} channel_type=${event.channel_type ?? "unknown"} user=${event.user ?? "none"}`,
    );
    const result = await handleSlackEvent(event, { teamId }).catch((error) => {
      console.error("[relay] Slack webhook event failed", error);
      return {
        error: error instanceof Error ? error.message : "Slack webhook failed",
      };
    });
    if (result && "error" in result && result.error) {
      if (payload.event_id) {
        await unmarkSlackEventProcessed(payload.event_id).catch((error) => {
          console.error("[relay] Slack event unmark failed", error);
        });
      }
      // Non-200 so Slack retries instead of permanently dropping the message.
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: 500 },
      );
    }
  }

  return NextResponse.json({ ok: true });
}
