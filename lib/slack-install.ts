import crypto from "node:crypto";

import type { SlackWorkspaceInstall } from "@/lib/types";

const INSTALL_PREFIX = "relay:slack:install:";
const INSTALL_INDEX = "relay:slack:installs";

function installSecrets(): string[] {
  const secrets = [
    process.env.SLACK_CLIENT_SECRET?.trim(),
    process.env.CRON_SECRET?.trim(),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(secrets)];
}

function encryptionKeyFor(secret: string) {
  return crypto.createHash("sha256").update(`${secret}:slack-install`).digest();
}

function encryptionKey() {
  const secret = installSecrets()[0];
  if (!secret) {
    throw new Error("Set SLACK_CLIENT_SECRET or CRON_SECRET for install encryption");
  }
  return encryptionKeyFor(secret);
}

export function encryptSlackInstallToken(token: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

function decryptWithSecret(payload: string, secret: string) {
  const raw = Buffer.from(payload, "base64url");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const encrypted = raw.subarray(28);
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKeyFor(secret),
    iv,
  );
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8",
  );
}

/** Prefer SLACK_CLIENT_SECRET, then CRON_SECRET — tokens may have been encrypted with either. */
export function decryptSlackInstallToken(payload: string): string {
  const secrets = installSecrets();
  if (!secrets.length) {
    throw new Error("Set SLACK_CLIENT_SECRET or CRON_SECRET for install encryption");
  }
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      return decryptWithSecret(payload, secret);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Slack install token decrypt failed");
}

async function redisOrNull() {
  const { getRedis, kvEnabled } = await import("@/lib/store");
  const { noteRedisError } = await import("@/lib/redis-failover");
  if (!kvEnabled()) return null;
  try {
    return await getRedis();
  } catch (error) {
    noteRedisError(error);
    return null;
  }
}

export async function saveSlackInstall(input: {
  teamId: string;
  teamName?: string;
  botToken: string;
  botUserId: string;
  installedByUserId?: string;
  scopes?: string[];
}) {
  const install: SlackWorkspaceInstall = {
    teamId: input.teamId,
    teamName: input.teamName,
    botTokenEnc: encryptSlackInstallToken(input.botToken),
    botUserId: input.botUserId,
    installedByUserId: input.installedByUserId,
    scopes: input.scopes ?? [],
    installedAt: new Date().toISOString(),
    isActive: true,
  };
  const client = await redisOrNull();
  if (!client) {
    throw new Error("Redis unavailable — cannot persist Slack install");
  }
  await client.set(`${INSTALL_PREFIX}${input.teamId}`, install);
  await client.sadd(INSTALL_INDEX, input.teamId);
  return install;
}

/** Optional OAuth install lookup. Returns undefined when Redis is down so env bot token is used. */
export async function getSlackInstall(
  teamId: string,
): Promise<SlackWorkspaceInstall | undefined> {
  if (!teamId) return undefined;
  const client = await redisOrNull();
  if (!client) return undefined;
  try {
    const stored = await client.get<SlackWorkspaceInstall>(
      `${INSTALL_PREFIX}${teamId}`,
    );
    if (!stored || !stored.isActive) return undefined;
    return stored;
  } catch (error) {
    const { noteRedisError } = await import("@/lib/redis-failover");
    noteRedisError(error);
    return undefined;
  }
}

export async function getSlackInstallBotToken(teamId: string) {
  const install = await getSlackInstall(teamId);
  if (!install?.botTokenEnc) return undefined;
  try {
    return decryptSlackInstallToken(install.botTokenEnc);
  } catch (error) {
    // Rotating SLACK_CLIENT_SECRET / CRON_SECRET must not drop Events API traffic.
    // Fall back to SLACK_BOT_TOKEN from env.
    console.error(
      "[relay] Slack install token decrypt failed; using env bot token",
      error,
    );
    return undefined;
  }
}

export async function deactivateSlackInstall(teamId: string) {
  const client = await redisOrNull();
  if (!client) return;
  const key = `${INSTALL_PREFIX}${teamId}`;
  try {
    const stored = await client.get<SlackWorkspaceInstall>(key);
    if (!stored) return;
    await client.set(key, {
      ...stored,
      isActive: false,
      botTokenEnc: "",
      uninstalledAt: new Date().toISOString(),
    });
    await client.srem(INSTALL_INDEX, teamId);
  } catch (error) {
    const { noteRedisError } = await import("@/lib/redis-failover");
    noteRedisError(error);
  }
}

export async function listSlackInstalls() {
  const client = await redisOrNull();
  if (!client) return [];
  try {
    const teamIds = await client.smembers(INSTALL_INDEX);
    const installs: SlackWorkspaceInstall[] = [];
    for (const teamId of teamIds) {
      const install = await getSlackInstall(teamId);
      if (install) installs.push(install);
    }
    return installs;
  } catch (error) {
    const { noteRedisError } = await import("@/lib/redis-failover");
    noteRedisError(error);
    return [];
  }
}
