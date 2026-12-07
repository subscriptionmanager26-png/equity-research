import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  shouldRecordSlackIngest,
  summarizeSlackIngest,
} from "./slack-ingest";
import type { SlackIngestRecord } from "./types";

function row(
  resolvedBotId: string | undefined,
  extras: Partial<SlackIngestRecord> = {},
): SlackIngestRecord {
  return {
    at: extras.at ?? "2026-12-07T00:00:00.000Z",
    eventType: extras.eventType ?? "message",
    channel: extras.channel ?? "C1",
    textPreview: extras.textPreview ?? "hello",
    mentionedIds: extras.mentionedIds ?? [],
    resolvedBotId,
    candidateIds: extras.candidateIds ?? [],
    intent: extras.intent ?? "ignore",
    reason: extras.reason,
    jobId: extras.jobId,
  };
}

describe("shouldRecordSlackIngest", () => {
  it("keeps drops and captures, skips Relay echo and Slack noise", () => {
    assert.equal(shouldRecordSlackIngest("not_pocketedge"), true);
    assert.equal(shouldRecordSlackIngest("invalid_signature"), true);
    assert.equal(shouldRecordSlackIngest("empty"), true);
    assert.equal(shouldRecordSlackIngest(undefined), true);
    assert.equal(shouldRecordSlackIngest("relay_outbound"), false);
    assert.equal(shouldRecordSlackIngest("duplicate_message"), false);
    assert.equal(shouldRecordSlackIngest("bot_message"), false);
  });
});

describe("summarizeSlackIngest", () => {
  it("reports zero changes on an empty log", () => {
    const summary = summarizeSlackIngest([]);
    assert.equal(summary.sampleSize, 0);
    assert.equal(summary.resolvedBotIdChanges, 0);
    assert.equal(summary.uniqueResolvedCount, 0);
    assert.equal(summary.currentResolvedBotId, null);
  });

  it("counts a stable id as zero changes", () => {
    const summary = summarizeSlackIngest([
      row("U_NEW"),
      row("U_NEW"),
      row("U_NEW"),
    ]);
    assert.equal(summary.resolvedBotIdChanges, 0);
    assert.equal(summary.uniqueResolvedCount, 1);
    assert.deepEqual(summary.uniqueResolvedBotIds, ["U_NEW"]);
    assert.equal(summary.currentResolvedBotId, "U_NEW");
  });

  it("counts adjacent changes in time order from a newest-first ring", () => {
    // Stored newest-first: C, B, B, A  →  time order A → B → C  = 2 changes
    const summary = summarizeSlackIngest([
      row("U_C", { at: "t3" }),
      row("U_B", { at: "t2b" }),
      row("U_B", { at: "t2a" }),
      row("U_A", { at: "t1" }),
    ]);
    assert.equal(summary.resolvedBotIdChanges, 2);
    assert.equal(summary.uniqueResolvedCount, 3);
    assert.deepEqual(summary.uniqueResolvedBotIds, ["U_A", "U_B", "U_C"]);
  });

  it("counts ignore vs capture and mentioned ids separately from resolved", () => {
    const summary = summarizeSlackIngest([
      row("U_BOT", {
        intent: "ignore",
        reason: "not_pocketedge",
        mentionedIds: ["U_TAGGED"],
        candidateIds: ["U_BOT"],
      }),
      row("U_BOT", {
        intent: "mention",
        jobId: "job_1",
        mentionedIds: ["U_BOT"],
        candidateIds: ["U_BOT"],
      }),
    ]);
    assert.equal(summary.ignoredCount, 1);
    assert.equal(summary.capturedCount, 1);
    assert.equal(summary.byReason.not_pocketedge, 1);
    assert.equal(summary.byReason.mention, 1);
    assert.deepEqual(summary.uniqueMentionedIds, ["U_TAGGED", "U_BOT"]);
    assert.deepEqual(summary.uniqueCandidateIds, ["U_BOT"]);
    assert.equal(summary.resolvedBotIdChanges, 0);
  });
});
