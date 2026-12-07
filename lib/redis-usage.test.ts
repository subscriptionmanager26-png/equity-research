import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { hasInFlightJobs, IN_FLIGHT_MAX_AGE_MS } from "./job-activity";
import { couldAddressRelay, explicitlyMentionsRelay } from "./slack";

describe("couldAddressRelay", () => {
  it("drops plain channel messages without an @", () => {
    assert.equal(couldAddressRelay({ type: "message", text: "any view on arbitrage funds?" }), false);
    assert.equal(couldAddressRelay({ type: "message" }), false);
  });

  it("keeps app_mention even when Slack strips the tag from the text", () => {
    assert.equal(couldAddressRelay({ type: "app_mention", text: "analyse this" }), true);
    assert.equal(couldAddressRelay({ type: "app_mention" }), true);
  });

  it("never drops a message the tag matcher would accept", () => {
    for (const text of [
      "<@U0BOT> analyse UBER",
      "<@U0BOT|PocketEdge> analyse UBER",
      "analyse UBER <@U0BOT>",
      "@pocketedge hello",
      "hey @PocketEdge: hello",
    ]) {
      assert.equal(explicitlyMentionsRelay(text, { mentionUserId: "U0BOT" }), true, text);
      assert.equal(couldAddressRelay({ type: "message", text }), true, text);
    }
  });
});

describe("hasInFlightJobs", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const job = (status: "queued" | "dispatched" | "delivering" | "replied" | "error", ageMs: number) => {
    const at = new Date(now - ageMs).toISOString();
    return { status, createdAt: at, updatedAt: at };
  };

  it("polls while a recent job is unfinished", () => {
    for (const status of ["queued", "dispatched", "delivering"] as const) {
      assert.equal(hasInFlightJobs([job(status, 60_000)], now), true, status);
    }
  });

  it("ignores abandoned and finished jobs", () => {
    assert.equal(
      hasInFlightJobs(
        [
          job("queued", IN_FLIGHT_MAX_AGE_MS + 1),
          job("delivering", 28 * 24 * 60 * 60 * 1000),
          job("replied", 1_000),
          job("error", 1_000),
        ],
        now,
      ),
      false,
    );
  });
});
