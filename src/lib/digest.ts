import * as db from "./db";
import { errorMessage } from "./http";
import type { DailyDigest, Summary, SummarySource, VideoRow, VideoStatus } from "./types";

/** Plain JSON shapes handed to client components (no Date objects). */
export interface DigestItem {
  id: string;
  channelId: string | null;
  channel: string;
  title: string;
  publishedAt: string;
  thumbnail: string;
  durationSeconds: number | null;
  status: VideoStatus;
  lastError: string | null;
  summary: Summary | null;
  source: SummarySource | null;
}

export interface DigestStatus {
  lastRun: { startedAt: string; finishedAt: string | null; status: string; summarized: number; errors: string[] } | null;
  lastSuccessAt: string | null;
  pending: number;
  channelErrors: { name: string; error: string }[];
}

export type DigestData =
  | {
      ok: true;
      generatedAt: string;
      items: DigestItem[];
      channels: { id: string; name: string }[];
      status: DigestStatus;
      daily: { day: string; content: DailyDigest; createdAt: string } | null;
    }
  | { ok: false; reason: "not-configured" | "unavailable"; message: string };

export function toItem(v: VideoRow): DigestItem {
  return {
    id: v.id,
    channelId: v.channel_id,
    channel: v.channel_title,
    title: v.title,
    publishedAt: new Date(v.published_at).toISOString(),
    thumbnail: v.thumbnail_url,
    durationSeconds: v.duration_seconds,
    status: v.status,
    lastError: v.last_error ?? null,
    summary: v.summary ?? null,
    source: v.summary_source ?? null,
  };
}

/** Never throws: the page always gets either data or a clear reason it has none. */
export async function loadDigest(): Promise<DigestData> {
  if (!process.env.DATABASE_URL) {
    return { ok: false, reason: "not-configured", message: "DATABASE_URL is not set on the server." };
  }
  try {
    const [videos, channels, runs, daily] = await Promise.all([
      db.listDigest(200),
      db.listActiveChannels(),
      db.lastRuns(20),
      db.latestDailyDigest(),
    ]);
    const last = runs[0];
    const lastSuccess = runs.find((r) => r.status === "ok" || r.status === "partial");
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      items: videos.map(toItem),
      channels: channels.map((c) => ({ id: c.id, name: c.name })),
      status: {
        lastRun: last
          ? {
              startedAt: new Date(last.started_at).toISOString(),
              finishedAt: last.finished_at ? new Date(last.finished_at).toISOString() : null,
              status: last.status,
              summarized: last.stats?.summarized ?? 0,
              errors: (last.errors ?? []).filter((e) => !e.scope.startsWith("video:")).map((e) => e.message),
            }
          : null,
        lastSuccessAt: lastSuccess?.finished_at ? new Date(lastSuccess.finished_at).toISOString() : null,
        pending: videos.filter((v) => v.status === "pending").length,
        channelErrors: channels.filter((c) => c.last_error).map((c) => ({ name: c.name, error: c.last_error! })),
      },
      daily: daily
        ? { day: daily.day, content: daily.content, createdAt: new Date(daily.created_at).toISOString() }
        : null,
    };
  } catch (e) {
    const msg = errorMessage(e);
    // Fresh database before the first scheduled run: tables don't exist yet.
    if (/relation .* does not exist/i.test(msg)) {
      return { ok: true, generatedAt: new Date().toISOString(), items: [], channels: [], status: { lastRun: null, lastSuccessAt: null, pending: 0, channelErrors: [] }, daily: null };
    }
    console.error("loadDigest failed:", msg);
    return { ok: false, reason: "unavailable", message: "The database did not respond." };
  }
}
