import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decryptSlackInstallToken,
  encryptSlackInstallToken,
} from "./slack-install";

function withEnv(values: Record<string, string | undefined>, fn: () => void) {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    const next = values[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("Slack install token encryption", () => {
  it("decrypts a token encrypted with CRON_SECRET after SLACK_CLIENT_SECRET is added", () => {
    let payload = "";
    withEnv(
      { CRON_SECRET: "cron-secret-one", SLACK_CLIENT_SECRET: undefined },
      () => {
        payload = encryptSlackInstallToken("xoxb-bot-token");
      },
    );
    withEnv(
      {
        SLACK_CLIENT_SECRET: "client-secret-two",
        CRON_SECRET: "cron-secret-one",
      },
      () => {
        assert.equal(decryptSlackInstallToken(payload), "xoxb-bot-token");
      },
    );
  });

  it("fails closed when no remaining secret matches the ciphertext", () => {
    let payload = "";
    withEnv(
      { CRON_SECRET: "old-secret", SLACK_CLIENT_SECRET: undefined },
      () => {
        payload = encryptSlackInstallToken("xoxb-bot-token");
      },
    );
    withEnv(
      { SLACK_CLIENT_SECRET: "new-secret", CRON_SECRET: "also-new" },
      () => {
        assert.throws(() => decryptSlackInstallToken(payload));
      },
    );
  });
});
