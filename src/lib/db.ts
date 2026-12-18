import postgres from "postgres";
import { settings } from "./config";
import type { DailyDigest, Summary, SummarySource, VideoRow } from "./types";

type Sql = ReturnType<typeof postgres>;

const globalForDb = globalThis as unknown as { __sql?: Sql };

/** One shared connection pool per process (important on serverless, where modules are re-evaluated). */
export function sql(): Sql {
  if (!settings.databaseUrl) throw new Error("DATABASE_URL is not set");
  if (!globalForDb.__sql) {
    globalForDb.__sql = postgres(cleanUrl(settings.databaseUrl), {
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false, // required for Neon's pooled (pgbouncer) connection string
      onnotice: () => {},
    });
  }
  return globalForDb.__sql;
}

/**
 * Neon's copy-paste string ends with `channel_binding=require`. postgres.js forwards unknown URL
 * params to the server as startup parameters, so we drop it; `sslmode=require` keeps TLS on.
 */
function cleanUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.searchParams.delete("channel_binding");
    return u.toString();
  } catch {
    return raw;
  }
}

export async function closeDb() {
  await globalForDb.__sql?.end({ timeout: 5 });
  globalForDb.__sql = undefined;
}

/** Idempotent schema setup. Runs at the start of every ingest, so a fresh database just works. */
export async function migrate() {
  const db = sql();
  await db`
    CREATE TABLE IF NOT EXISTS channels (
      id              text PRIMARY KEY,
      handle          text,
      name            text NOT NULL,
      active          boolean NOT NULL DEFAULT true,
      last_checked_at timestamptz,
      last_error      text
    )`;
  await db`
    CREATE TABLE IF NOT EXISTS videos (
      id               text PRIMARY KEY,
      channel_id       text,
      channel_title    text NOT NULL,
      title            text NOT NULL,
      description      text NOT NULL DEFAULT '',
      published_at     timestamptz NOT NULL,
      thumbnail_url    text NOT NULL,
      duration_seconds integer,
      status           text NOT NULL DEFAULT 'pending',
      attempts         integer NOT NULL DEFAULT 0,
      last_error       text,
      summary          jsonb,
      summary_source   text,
      model            text,
      origin           text NOT NULL DEFAULT 'feed',
      created_at       timestamptz NOT NULL DEFAULT now(),
      summarized_at    timestamptz
    )`;
  await db`CREATE INDEX IF NOT EXISTS videos_published_idx ON videos (published_at DESC)`;
  await db`CREATE INDEX IF NOT EXISTS videos_status_idx ON videos (status)`;
  await db`
    CREATE TABLE IF NOT EXISTS runs (
      id          serial PRIMARY KEY,
      trigger     text NOT NULL,
      started_at  timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      status      text NOT NULL DEFAULT 'running',
      stats       jsonb NOT NULL DEFAULT '{}'::jsonb,
      errors      jsonb NOT NULL DEFAULT '[]'::jsonb
    )`;
  await db`
    CREATE TABLE IF NOT EXISTS llm_usage (
      day           date NOT NULL,
      model         text NOT NULL,
      requests      integer NOT NULL DEFAULT 0,
      video_seconds integer NOT NULL DEFAULT 0,
      input_tokens  bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (day, model)
    )`;
  await db`
    CREATE TABLE IF NOT EXISTS daily_digests (
      day        date PRIMARY KEY,
      content    jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`;
  await db`
    CREATE TABLE IF NOT EXISTS on_demand_requests (
      id         serial PRIMARY KEY,
      ip_hash    text NOT NULL,
      video_id   text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`;
}

// ---------- channels ----------

export async function upsertChannel(c: { id: string; handle?: string; name: string }) {
  await sql()`
    INSERT INTO channels (id, handle, name, active)
    VALUES (${c.id}, ${c.handle ?? null}, ${c.name}, true)
    ON CONFLICT (id) DO UPDATE SET handle = EXCLUDED.handle, name = EXCLUDED.name, active = true`;
}

/** Channels removed from config stay in the DB (history) but are hidden and no longer fetched. */
export async function deactivateChannelsExcept(ids: string[]) {
  if (ids.length === 0) return;
  await sql()`UPDATE channels SET active = false WHERE id <> ALL(${ids})`;
}

export async function markChannelChecked(id: string, error: string | null) {
  await sql()`UPDATE channels SET last_checked_at = now(), last_error = ${error} WHERE id = ${id}`;
}

export async function cachedChannelIdForHandle(handle: string): Promise<string | null> {
  const rows = await sql()`SELECT id FROM channels WHERE handle = ${handle} LIMIT 1`;
  return rows[0]?.id ?? null;
}

// ---------- videos ----------

export interface NewVideo {
  id: string;
  channel_id: string | null;
  channel_title: string;
  title: string;
  description: string;
  published_at: Date;
  thumbnail_url: string;
  duration_seconds: number | null;
  origin?: "feed" | "on_demand";
  status?: "pending" | "skipped";
  last_error?: string | null;
}

/** Inserts only videos we have never seen. Returns the ids that were actually new. Dedup = primary key. */
export async function insertNewVideos(videos: NewVideo[]): Promise<string[]> {
  if (videos.length === 0) return [];
  const rows = videos.map((v) => ({
    id: v.id,
    channel_id: v.channel_id,
    channel_title: v.channel_title,
    title: v.title,
    description: v.description,
    published_at: v.published_at,
    thumbnail_url: v.thumbnail_url,
    duration_seconds: v.duration_seconds,
    origin: v.origin ?? "feed",
    status: v.status ?? "pending",
    last_error: v.last_error ?? null,
  }));
  const inserted = await sql()`
    INSERT INTO videos ${sql()(rows)}
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
  return inserted.map((r) => r.id as string);
}

export async function knownVideoIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql()`SELECT id FROM videos WHERE id = ANY(${ids})`;
  return new Set(rows.map((r) => r.id as string));
}

/** Newest first, so fresh uploads are summarized before backlog. */
export async function pendingVideos(limit: number): Promise<VideoRow[]> {
  return (await sql()`
    SELECT * FROM videos WHERE status = 'pending' AND origin = 'feed'
    ORDER BY published_at DESC LIMIT ${limit}`) as unknown as VideoRow[];
}

export async function countPending(): Promise<number> {
  const [r] = await sql()`SELECT count(*)::int AS n FROM videos WHERE status = 'pending'`;
  return r.n;
}

export async function getVideo(id: string): Promise<VideoRow | null> {
  const rows = await sql()`SELECT * FROM videos WHERE id = ${id}`;
  return (rows[0] as unknown as VideoRow) ?? null;
}

export async function saveSummary(id: string, summary: Summary, source: SummarySource, model: string) {
  await sql()`
    UPDATE videos SET summary = ${sql().json(summary as never)}, summary_source = ${source}, model = ${model},
      status = 'summarized', summarized_at = now(), last_error = NULL, attempts = attempts + 1
    WHERE id = ${id}`;
}

export async function recordFailure(id: string, error: string, finalStatus: "pending" | "failed") {
  await sql()`
    UPDATE videos SET attempts = attempts + 1, last_error = ${error.slice(0, 500)}, status = ${finalStatus}
    WHERE id = ${id}`;
}

/** Transient (Google-side) failure: remember the message for the UI but don't count an attempt. */
export async function noteTransientError(id: string, error: string) {
  await sql()`UPDATE videos SET last_error = ${error.slice(0, 500)} WHERE id = ${id}`;
}

/** Give back attempts that were used up by transient errors rather than by the video itself. */
export async function resetTransientAttempts() {
  await sql()`
    UPDATE videos SET attempts = 0
    WHERE status = 'pending' AND attempts > 0
      AND (last_error ~ 'HTTP 5[0-9][0-9]|high demand|busy' OR last_error = 'undefined')`;
}

export async function updateVideoDetails(
  id: string,
  d: { description?: string; duration_seconds?: number | null; status?: "pending" | "skipped"; last_error?: string | null },
) {
  await sql()`
    UPDATE videos SET
      description = COALESCE(${d.description ?? null}, description),
      duration_seconds = COALESCE(${d.duration_seconds ?? null}, duration_seconds),
      status = COALESCE(${d.status ?? null}, status),
      last_error = COALESCE(${d.last_error ?? null}, last_error)
    WHERE id = ${id}`;
}

// ---------- digest page ----------

export async function listDigest(limit = 200): Promise<VideoRow[]> {
  return (await sql()`
    SELECT v.* FROM videos v
    LEFT JOIN channels c ON c.id = v.channel_id
    WHERE v.origin = 'feed' AND v.status <> 'skipped' AND COALESCE(c.active, true)
    ORDER BY v.published_at DESC
    LIMIT ${limit}`) as unknown as VideoRow[];
}

export interface ChannelStatus {
  id: string;
  name: string;
  last_checked_at: Date | null;
  last_error: string | null;
}

export async function listActiveChannels(): Promise<ChannelStatus[]> {
  return (await sql()`
    SELECT id, name, last_checked_at, last_error FROM channels WHERE active ORDER BY name`) as unknown as ChannelStatus[];
}

export interface RunRow {
  id: number;
  trigger: string;
  started_at: Date;
  finished_at: Date | null;
  status: "running" | "ok" | "partial" | "failed";
  stats: Record<string, number>;
  errors: { scope: string; message: string }[];
}

export async function lastRuns(n = 5): Promise<RunRow[]> {
  return (await sql()`SELECT * FROM runs ORDER BY started_at DESC LIMIT ${n}`) as unknown as RunRow[];
}

export async function startRun(trigger: string): Promise<number> {
  const [r] = await sql()`INSERT INTO runs (trigger) VALUES (${trigger}) RETURNING id`;
  return r.id;
}

export async function finishRun(
  id: number,
  status: RunRow["status"],
  stats: Record<string, number>,
  errors: RunRow["errors"],
) {
  await sql()`
    UPDATE runs SET finished_at = now(), status = ${status},
      stats = ${sql().json(stats)}, errors = ${sql().json(errors as never)}
    WHERE id = ${id}`;
}

/** Runs stuck in 'running' (e.g. the job was killed) are closed so the status bar stays honest. */
export async function closeStaleRuns() {
  await sql()`
    UPDATE runs SET status = 'failed', finished_at = now(),
      errors = errors || '[{"scope":"run","message":"run did not finish (timed out or was cancelled)"}]'::jsonb
    WHERE status = 'running' AND started_at < now() - interval '1 hour'`;
}

// ---------- LLM usage / budgets ----------

export async function recordUsage(
  model: string,
  u: { videoSeconds?: number; inputTokens?: number; outputTokens?: number },
) {
  await sql()`
    INSERT INTO llm_usage (day, model, requests, video_seconds, input_tokens, output_tokens)
    VALUES ((now() AT TIME ZONE 'America/Los_Angeles')::date, ${model}, 1,
            ${u.videoSeconds ?? 0}, ${u.inputTokens ?? 0}, ${u.outputTokens ?? 0})
    ON CONFLICT (day, model) DO UPDATE SET
      requests = llm_usage.requests + 1,
      video_seconds = llm_usage.video_seconds + EXCLUDED.video_seconds,
      input_tokens = llm_usage.input_tokens + EXCLUDED.input_tokens,
      output_tokens = llm_usage.output_tokens + EXCLUDED.output_tokens`;
}

/** Gemini quotas reset at midnight Pacific, so the budget day is Pacific too. */
export async function videoSecondsUsedToday(): Promise<number> {
  const [r] = await sql()`
    SELECT COALESCE(sum(video_seconds), 0)::int AS s FROM llm_usage
    WHERE day = (now() AT TIME ZONE 'America/Los_Angeles')::date`;
  return r.s;
}

// ---------- daily digest ----------

export async function saveDailyDigest(day: string, content: DailyDigest) {
  await sql()`
    INSERT INTO daily_digests (day, content) VALUES (${day}, ${sql().json(content as never)})
    ON CONFLICT (day) DO UPDATE SET content = EXCLUDED.content, created_at = now()`;
}

export async function latestDailyDigest(): Promise<{ day: string; content: DailyDigest; created_at: Date } | null> {
  const rows = await sql()`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, content, created_at FROM daily_digests
    ORDER BY day DESC LIMIT 1`;
  return (rows[0] as never) ?? null;
}

export async function summarizedSince(hours: number): Promise<VideoRow[]> {
  return (await sql()`
    SELECT * FROM videos WHERE status = 'summarized' AND origin = 'feed'
      AND published_at > now() - make_interval(hours => ${hours})
    ORDER BY published_at DESC LIMIT 30`) as unknown as VideoRow[];
}

// ---------- on-demand rate limiting ----------

export async function onDemandCounts(ipHash: string): Promise<{ ipLastHour: number; today: number }> {
  const [r] = await sql()`
    SELECT
      count(*) FILTER (WHERE ip_hash = ${ipHash} AND created_at > now() - interval '1 hour')::int AS ip_last_hour,
      count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS today
    FROM on_demand_requests`;
  return { ipLastHour: r.ip_last_hour, today: r.today };
}

export async function logOnDemand(ipHash: string, videoId: string) {
  await sql()`INSERT INTO on_demand_requests (ip_hash, video_id) VALUES (${ipHash}, ${videoId})`;
}
