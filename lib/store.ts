import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { isRedisFailoverActive, noteRedisError } from "@/lib/redis-failover";
import type { StoreData } from "@/lib/types";

const DATA_DIR = path.join(process.cwd(), ".data");
const STORE_PATH = path.join(DATA_DIR, "store.json");
const KV_KEY = "relay:store";
const STORE_LOCK_KEY = "relay:store:lock";
const STORE_LOCK_TTL_MS = 8_000;
const STORE_LOCK_WAIT_MS = 20_000;
const BLOB_PATH = "relay/store.json";

const emptyStore = (): StoreData => ({
  jobs: [],
  chats: [],
  slackThreads: {},
  processedSlackEvents: [],
  slackPollCursors: {},
  processedSlackMessages: [],
  slackIngest: [],
});

let queue: Promise<unknown> = Promise.resolve();

function blobEnabled() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID,
  );
}

function firstEnv(names: string[]) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!value?.trim()) continue;
    if (names.some((name) => key === name || key.endsWith(`_${name}`))) {
      return value.trim();
    }
  }
  return "";
}

function redisCredentials() {
  const url = firstEnv([
    "UPSTASH_REDIS_REST_URL",
    "KV_REST_API_URL",
  ]);
  const token = firstEnv([
    "UPSTASH_REDIS_REST_TOKEN",
    "KV_REST_API_TOKEN",
  ]);
  if (!url || !token) return undefined;
  return { url, token };
}

export function kvEnabled() {
  // Forced Blob/file, or quota/outage: treat Redis as off.
  const forced = (process.env.RELAY_STORE ?? "").trim().toLowerCase();
  if (forced === "blob" || forced === "file") return false;
  if (isRedisFailoverActive()) return false;
  return Boolean(redisCredentials());
}

export function redisConfigured() {
  return Boolean(redisCredentials());
}

let redisClient: import("@upstash/redis").Redis | undefined;

export async function getRedis() {
  const creds = redisCredentials();
  if (!creds) throw new Error("Upstash Redis is not configured");
  if (!redisClient) {
    const { Redis } = await import("@upstash/redis");
    redisClient = new Redis(creds);
  }
  return redisClient;
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cross-instance lock for the Redis store. The in-process `withLock` only
 * serializes work on one Vercel isolate; without this, concurrent read-modify-write
 * cycles overwrite each other and drop jobs (orphaned Cursor agents).
 */
async function withRedisStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const redis = await getRedis();
  const token = randomUUID();
  const deadline = Date.now() + STORE_LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const ok = await redis.set(STORE_LOCK_KEY, token, {
      nx: true,
      px: STORE_LOCK_TTL_MS,
    });
    if (ok === "OK") {
      try {
        return await fn();
      } finally {
        const current = await redis.get<string>(STORE_LOCK_KEY);
        if (current === token) {
          await redis.del(STORE_LOCK_KEY);
        }
      }
    }
    await sleep(40 + Math.floor(Math.random() * 80));
  }
  throw new Error("Timed out waiting for Relay store lock");
}

async function readStoreFromFile(): Promise<StoreData> {
  try {
    const raw = await readFile(STORE_PATH, "utf8");
    const parsed = JSON.parse(raw) as StoreData;
    return normalizeStore(parsed);
  } catch {
    return emptyStore();
  }
}

async function writeStoreToFile(data: StoreData): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(STORE_PATH, JSON.stringify(data, null, 2), "utf8");
}

function isValidJob(item: unknown): item is StoreData["jobs"][number] {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string"
  );
}

function normalizeStore(parsed: StoreData): StoreData {
  const jobs = (parsed.jobs ?? []).filter(isValidJob);
  return {
    jobs,
    chats: parsed.chats ?? [],
    slackThreads: parsed.slackThreads ?? {},
    processedSlackEvents: parsed.processedSlackEvents ?? [],
    inbound: parsed.inbound ?? [],
    bot: parsed.bot,
    slackBot: parsed.slackBot,
    slackSearchCursor: parsed.slackSearchCursor,
    slackPollCursors: parsed.slackPollCursors ?? {},
    processedSlackMessages: parsed.processedSlackMessages ?? [],
    slackLastPollAt: parsed.slackLastPollAt,
    slackPollNextScheduledAt: parsed.slackPollNextScheduledAt,
    telegramOffset: parsed.telegramOffset,
    slackIngest: parsed.slackIngest ?? [],
  };
}

const SLACK_POLL_CHAIN_KEY = "relay:slack-poll-chain";
const SLACK_MSG_PREFIX = "relay:slack-msg:";
const TELEGRAM_MSG_PREFIX = "relay:telegram-msg:";

export async function isSlackInboundMessageProcessed(messageKey: string): Promise<boolean> {
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      return Boolean(await redis.get(`${SLACK_MSG_PREFIX}${messageKey}`));
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  const data = await getStore();
  return Boolean(data.processedSlackMessages?.includes(messageKey));
}

/** Cross-instance dedupe for a Slack channel:ts before dispatching a job. */
export async function claimSlackInboundMessage(messageKey: string): Promise<boolean> {
  const ttlSeconds = 60 * 60 * 24 * 14;
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      const ok = await redis.set(`${SLACK_MSG_PREFIX}${messageKey}`, "1", {
        nx: true,
        ex: ttlSeconds,
      });
      return ok === "OK";
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  return updateStore((data) => {
    data.processedSlackMessages = data.processedSlackMessages ?? [];
    if (data.processedSlackMessages.includes(messageKey)) return false;
    data.processedSlackMessages.unshift(messageKey);
    data.processedSlackMessages = data.processedSlackMessages.slice(0, 2000);
    return true;
  });
}

/** Drop a claim so Slack retries can ingest after a failed handle. */
export async function releaseSlackInboundMessage(messageKey: string) {
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      await redis.del(`${SLACK_MSG_PREFIX}${messageKey}`);
      return;
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  await updateStore((data) => {
    data.processedSlackMessages = (data.processedSlackMessages ?? []).filter(
      (key) => key !== messageKey,
    );
  });
}

/** Cross-instance dedupe for a Telegram chat:message_id before dispatching. */
export async function claimTelegramInboundMessage(
  chatId: number,
  messageId: number,
): Promise<boolean> {
  const messageKey = `${chatId}:${messageId}`;
  const ttlSeconds = 60 * 60 * 24 * 14;
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      const ok = await redis.set(`${TELEGRAM_MSG_PREFIX}${messageKey}`, "1", {
        nx: true,
        ex: ttlSeconds,
      });
      return ok === "OK";
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  return updateStore((data) => {
    data.processedSlackMessages = data.processedSlackMessages ?? [];
    const key = `tg:${messageKey}`;
    if (data.processedSlackMessages.includes(key)) return false;
    data.processedSlackMessages.unshift(key);
    data.processedSlackMessages = data.processedSlackMessages.slice(0, 2000);
    return true;
  });
}

/** One-at-a-time slot so Vercel minute scans cannot fork into parallel loops. */
export async function acquireSlackPollChainSlot(ttlSeconds = 52): Promise<boolean> {
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      const ok = await redis.set(SLACK_POLL_CHAIN_KEY, "1", {
        nx: true,
        ex: ttlSeconds,
      });
      return ok === "OK";
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  return updateStore((data) => {
    const until = Date.parse(data.slackPollNextScheduledAt ?? "") || 0;
    if (until > Date.now()) return false;
    data.slackPollNextScheduledAt = new Date(
      Date.now() + ttlSeconds * 1000,
    ).toISOString();
    return true;
  });
}

export async function releaseSlackPollChainSlot() {
  if (kvEnabled()) {
    try {
      const redis = await getRedis();
      await redis.del(SLACK_POLL_CHAIN_KEY);
      return;
    } catch (error) {
      if (!noteRedisError(error)) throw error;
    }
  }
  await updateStore((data) => {
    data.slackPollNextScheduledAt = new Date(0).toISOString();
  });
}

let lastGoodStore: StoreData | undefined;
let blobReadFailed = false;

async function readStoreFromBlob(): Promise<StoreData> {
  const { get } = await import("@vercel/blob");
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await get(BLOB_PATH, {
        access: "private",
        useCache: false,
      });
      if (!result || result.statusCode !== 200 || !result.stream) {
        blobReadFailed = false;
        return lastGoodStore ?? emptyStore();
      }
      const raw = await new Response(result.stream).text();
      if (!raw.trim()) {
        blobReadFailed = false;
        return lastGoodStore ?? emptyStore();
      }
      const store = normalizeStore(JSON.parse(raw) as StoreData);
      lastGoodStore = store;
      blobReadFailed = false;
      return store;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
  blobReadFailed = true;
  if (lastGoodStore) {
    console.error("[relay] Blob read failed; using last good store", lastError);
    return lastGoodStore;
  }
  throw lastError;
}

function jobUpdatedAtMs(job: { updatedAt?: string; createdAt?: string }) {
  return Date.parse(job.updatedAt || job.createdAt || "") || 0;
}

/**
 * Merge jobs by id keeping the newest updatedAt so concurrent Blob RMW
 * (Slack dedupe vs settle) cannot clobber a replied job back to delivering.
 */
function mergeStoreJobs(base: StoreData, incoming: StoreData): StoreData {
  const byId = new Map<string, StoreData["jobs"][number]>();
  for (const job of base.jobs ?? []) {
    if (job?.id) byId.set(job.id, job);
  }
  for (const job of incoming.jobs ?? []) {
    if (!job?.id) continue;
    const prev = byId.get(job.id);
    if (!prev || jobUpdatedAtMs(job) >= jobUpdatedAtMs(prev)) {
      byId.set(job.id, job);
    }
  }
  const jobs = [...byId.values()].sort(
    (a, b) => jobUpdatedAtMs(b) - jobUpdatedAtMs(a),
  );
  return {
    ...incoming,
    jobs,
    // Prefer newer thread map entries without dropping siblings.
    slackThreads: {
      ...(base.slackThreads ?? {}),
      ...(incoming.slackThreads ?? {}),
    },
  };
}

async function writeStoreToBlob(data: StoreData): Promise<void> {
  if (blobReadFailed) {
    console.error("[relay] Skipping blob write after a failed read");
    return;
  }
  // Re-read just before write to reduce lost updates across Vercel isolates.
  const latest = await readStoreFromBlob().catch(() => lastGoodStore ?? emptyStore());
  const merged = mergeStoreJobs(latest, data);
  const { put } = await import("@vercel/blob");
  await put(BLOB_PATH, JSON.stringify(merged), {
    access: "private",
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: "application/json",
    cacheControlMaxAge: 0,
  });
  lastGoodStore = merged;
}

async function readStoreFromKv(): Promise<StoreData> {
  const redis = await getRedis();
  const parsed = await redis.get<StoreData>(KV_KEY);
  return parsed ? normalizeStore(parsed) : emptyStore();
}

async function writeStoreToKv(data: StoreData): Promise<void> {
  const redis = await getRedis();
  await redis.set(KV_KEY, data);
}

function activeBackend(): "upstash-redis" | "vercel-blob" | "local-file" {
  const forced = (process.env.RELAY_STORE ?? "").trim().toLowerCase();
  if (forced === "blob" && blobEnabled()) return "vercel-blob";
  if (forced === "file") return "local-file";
  if (kvEnabled()) return "upstash-redis";
  if (blobEnabled()) return "vercel-blob";
  return "local-file";
}

async function readStore(): Promise<StoreData> {
  const backend = activeBackend();
  if (backend === "upstash-redis") {
    try {
      return await readStoreFromKv();
    } catch (error) {
      if (noteRedisError(error) && blobEnabled()) {
        console.error("[relay] Redis read failed; falling back to Blob store");
        return readStoreFromBlob();
      }
      throw error;
    }
  }
  if (backend === "vercel-blob") return readStoreFromBlob();
  return readStoreFromFile();
}

async function writeStore(data: StoreData): Promise<void> {
  const backend = activeBackend();
  if (backend === "upstash-redis") {
    try {
      await writeStoreToKv(data);
      return;
    } catch (error) {
      if (noteRedisError(error) && blobEnabled()) {
        console.error("[relay] Redis write failed; falling back to Blob store");
        await writeStoreToBlob(data);
        return;
      }
      throw error;
    }
  }
  if (backend === "vercel-blob") return writeStoreToBlob(data);
  return writeStoreToFile(data);
}

async function runStoreMutation<T>(
  mutator: (data: StoreData) => T | Promise<T>,
): Promise<T> {
  const data = await readStore();
  const result = await mutator(data);
  await writeStore(data);
  return result;
}

export function updateStore<T>(
  mutator: (data: StoreData) => T | Promise<T>,
): Promise<T> {
  return withLock(async () => {
    if (activeBackend() === "upstash-redis") {
      try {
        return await withRedisStoreLock(() => runStoreMutation(mutator));
      } catch (error) {
        if (noteRedisError(error) && blobEnabled()) {
          console.error("[relay] Redis mutation failed; using Blob store");
          return runStoreMutation(mutator);
        }
        throw error;
      }
    }
    return runStoreMutation(mutator);
  });
}

export function getStore(): Promise<StoreData> {
  return withLock(async () => {
    if (activeBackend() === "upstash-redis") {
      try {
        return await withRedisStoreLock(() => readStore());
      } catch (error) {
        if (noteRedisError(error) && blobEnabled()) {
          console.error("[relay] Redis getStore failed; using Blob store");
          return readStore();
        }
        throw error;
      }
    }
    return readStore();
  });
}

export function storeBackend() {
  return activeBackend();
}
