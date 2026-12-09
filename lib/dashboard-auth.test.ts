import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { GET as getJobs } from "../app/api/jobs/route";
import { POST as simulate } from "../app/api/jobs/simulate/route";
import { GET as getStatus } from "../app/api/status/route";
import { POST as trigger } from "../app/api/trigger/route";
import { dashboardAuthError } from "./dashboard-auth";

const SECRET = "test-dashboard-secret";

function request(path: string, authorization?: string, method = "GET") {
  return new Request(`http://localhost${path}`, {
    method,
    headers: authorization ? { authorization } : {},
    body: method === "POST" ? JSON.stringify({ text: "hello" }) : undefined,
  });
}

const guarded = [
  ["GET /api/jobs", (auth?: string) => getJobs(request("/api/jobs", auth))],
  [
    "POST /api/trigger",
    (auth?: string) => trigger(request("/api/trigger", auth, "POST")),
  ],
  [
    "POST /api/jobs/simulate",
    (auth?: string) => simulate(request("/api/jobs/simulate", auth, "POST")),
  ],
] as const;

describe("dashboard auth", () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.DASHBOARD_SECRET;
    process.env.DASHBOARD_SECRET = SECRET;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.DASHBOARD_SECRET;
    else process.env.DASHBOARD_SECRET = previous;
  });

  it("accepts the configured bearer token", () => {
    assert.equal(
      dashboardAuthError(request("/api/jobs", `Bearer ${SECRET}`)),
      null,
    );
  });

  for (const [name, call] of guarded) {
    it(`${name} rejects missing and wrong credentials`, async () => {
      assert.equal((await call()).status, 401);
      assert.equal((await call("Bearer wrong")).status, 401);
      assert.equal((await call(SECRET)).status, 401);
    });

    it(`${name} stays closed when DASHBOARD_SECRET is unset`, async () => {
      delete process.env.DASHBOARD_SECRET;
      assert.equal((await call()).status, 503);
      assert.equal((await call("Bearer anything")).status, 503);
    });
  }

  it("GET /api/status gives anonymous callers no user data", async () => {
    const response = await getStatus(request("/api/status"));
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(typeof body.slackConfigured, "boolean");
    for (const field of [
      "chats",
      "slackInstalls",
      "slackInstallCount",
      "bot",
      "slackBot",
      "jobCount",
      "slackLastPollAt",
    ]) {
      assert.equal(field in body, false, field);
    }
  });
});
