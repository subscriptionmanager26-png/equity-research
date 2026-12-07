export type JobStatus =
  | "queued"
  | "dispatched"
  | "delivering"
  | "replied"
  | "error";

export type PendingArtifacts = {
  agentId: string;
  mentionedPaths: string[];
  attempts: number;
};

export type JobSource = "telegram" | "dashboard" | "slack";

export type JobEvent = {
  at: string;
  type: string;
  detail: string;
};

export type JobFile = {
  fileId: string;
  name: string;
  mime?: string;
  size?: number;
  /** Pre-resolved download URL (Slack private URLs). */
  url?: string;
};

export type JobReply = {
  message: string;
  status: string;
  receivedAt: string;
  telegramMessageId?: number;
  slackMessageTs?: string;
  files?: string[];
};

export type Job = {
  id: string;
  createdAt: string;
  updatedAt: string;
  source: JobSource;
  chatId?: number;
  username?: string;
  displayName?: string;
  slackChannelId?: string;
  slackThreadTs?: string;
  slackTeamId?: string;
  slackUserId?: string;
  slackMessageTs?: string;
  prompt: string;
  threadContext?: string;
  files?: JobFile[];
  status: JobStatus;
  cursorHttpStatus?: number;
  cursorBody?: unknown;
  cursorAgentId?: string;
  /**
   * Which Cursor API key launched this agent (`CURSOR_WEBHOOK_TOKEN` vs
   * `Cursor_webhook_token_saffronai`). Settle/follow-up must use the same account.
   */
  cursorTokenSlot?: "primary" | "saffronai";
  /** When set, Relay follows up this Cloud Agent instead of creating a new one. */
  followUpAgentId?: string;
  telegramInboundMessageId?: number;
  telegramAckMessageId?: number;
  pendingArtifacts?: PendingArtifacts;
  reply?: JobReply;
  error?: string;
  events: JobEvent[];
};

export type TelegramChat = {
  chatId: number;
  username?: string;
  displayName?: string;
  firstSeenAt: string;
  lastMessageAt: string;
};

export type SlackThreadRef = {
  channelId: string;
  threadTs: string;
  lastJobId?: string;
  updatedAt: string;
};

export type StoreData = {
  jobs: Job[];
  chats: TelegramChat[];
  slackThreads?: Record<string, SlackThreadRef>;
  processedSlackEvents?: string[];
  inbound?: InboundMessage[];
  bot?: {
    id: number;
    username?: string;
    name?: string;
    checkedAt: string;
  };
  slackBot?: {
    id: string;
    userId: string;
    teamId?: string;
    name?: string;
    checkedAt: string;
  };
  slackHuman?: {
    id: string;
    userId: string;
    teamId?: string;
    name?: string;
    checkedAt: string;
  };
  slackSearchCursor?: string;
  slackPollCursors?: Record<string, string>;
  processedSlackMessages?: string[];
  slackLastPollAt?: string;
  slackPollNextScheduledAt?: string;
  telegramOffset?: number;
  /** Newest-first ring of Slack ingest decisions (drops included). */
  slackIngest?: SlackIngestRecord[];
};

export type SlackIngestIntent = "mention" | "follow_up" | "ignore" | "error";

export type SlackIngestRecord = {
  at: string;
  eventType: string;
  channel: string;
  channelType?: string;
  textPreview: string;
  mentionedIds: string[];
  resolvedBotId?: string;
  candidateIds: string[];
  intent: SlackIngestIntent;
  reason?: string;
  jobId?: string;
};

export type SlackIngestSummary = {
  sampleSize: number;
  uniqueResolvedBotIds: string[];
  uniqueResolvedCount: number;
  resolvedBotIdChanges: number;
  uniqueMentionedIds: string[];
  uniqueCandidateIds: string[];
  ignoredCount: number;
  capturedCount: number;
  byReason: Record<string, number>;
  currentResolvedBotId: string | null;
};

export type InboundMessage = {
  at: string;
  chatId: number;
  text?: string;
  kind: string;
  files?: string[];
};

export type SlackWorkspaceInstall = {
  teamId: string;
  teamName?: string;
  botTokenEnc: string;
  botUserId: string;
  installedByUserId?: string;
  scopes?: string[];
  installedAt: string;
  isActive: boolean;
  uninstalledAt?: string;
};

export type SlackInboundEvent = {
  type: string;
  team?: string;
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  permalink?: string;
  channel: string;
  channel_type?: string;
  bot_id?: string;
  subtype?: string;
  metadata?: { event_type?: string };
  /** Slack Block Kit payload — user mentions often live here, not in `text`. */
  blocks?: unknown;
  files?: {
    id: string;
    name?: string;
    mimetype?: string;
    size?: number;
    url_private_download?: string;
  }[];
};
