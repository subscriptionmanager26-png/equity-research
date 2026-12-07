import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  explicitlyMentionsRelay,
  messageTriggersRelay,
  slackMessageIsAddressed,
} from "./slack";

describe("messageTriggersRelay", () => {
  it("wakes on @pocketedge at the start of a user question", () => {
    assert.equal(
      messageTriggersRelay(
        "@pocketedge: no midcap50momentum150 funds 2y+?\n\nAlso, test returns",
      ),
      true,
    );
    assert.equal(messageTriggersRelay("@pocketedge hello"), true);
  });

  it("requires @ for plain trigger word in channels", () => {
    assert.equal(explicitlyMentionsRelay("pocketedge what is RELIANCE?"), false);
    assert.equal(explicitlyMentionsRelay("@pocketedge what is RELIANCE?"), true);
    assert.equal(
      explicitlyMentionsRelay("pocketedge what is RELIANCE?", {
        mentionUserId: "U0BOT",
      }),
      false,
    );
    assert.equal(
      explicitlyMentionsRelay("<@U0BOT> what is RELIANCE?", {
        mentionUserId: "U0BOT",
      }),
      true,
    );
  });

  it("treats bot DMs as addressed without an @mention", () => {
    assert.equal(
      slackMessageIsAddressed({
        type: "message",
        text: "summarize NVDA earnings",
        channelId: "D0BOTDM",
        channelType: "im",
      }),
      true,
    );
    assert.equal(
      slackMessageIsAddressed({
        type: "message",
        text: "summarize NVDA earnings",
        channelId: "C0CHANNEL",
        channelType: "channel",
      }),
      false,
    );
  });

  it("does not treat Relay answers that mention pocketedge later as new jobs", () => {
    assert.equal(
      messageTriggersRelay(
        "Got it — your summary matches how this works.\n\n*@pocketedge* wakes the agent in a thread",
      ),
      false,
    );
    assert.equal(
      messageTriggersRelay(
        "Ready when you are.\n\nYou've set the stage — @pocketedge in a thread, one agent per thread",
      ),
      false,
    );
  });
});
