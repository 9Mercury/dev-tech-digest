import { settings } from "../config";
import { HttpError, fetchWithRetry } from "../http";
import type { FeedVideo } from "./rss";

/**
 * YouTube Data API v3 helpers. Everything here is optional: the pipeline works from RSS alone.
 * Quota cost per call (free quota is 10,000 units/day):
 *   videos.list        1 unit per 50 videos   -> durations, full descriptions, live status
 *   channels.list      1 unit                 -> resolve @handle to channel id
 *   playlistItems.list 1 unit                 -> fallback listing when the RSS feed is down
 * We never call search.list (100 units).
 */
const BASE = "https://www.googleapis.com/youtube/v3";

export const youtubeApiEnabled = () => Boolean(settings.youtubeKey);

async function call(path: string, params: Record<string, string>) {
  const qs = new URLSearchParams({ ...params, key: settings.youtubeKey });
  const res = await fetchWithRetry(`${BASE}/${path}?${qs}`, { timeoutMs: 15000 });
  if (!res.ok) {
    const body = await res.text();
    const reason = body.match(/"reason":\s*"(\w+)"/)?.[1] ?? "";
    // quotaExceeded / dailyLimitExceeded come back as 403
    throw new HttpError(res.status, `YouTube API ${path} failed: HTTP ${res.status} ${reason}`.trim(), body);
  }
  return res.json();
}

export function isQuotaError(e: unknown) {
  return e instanceof HttpError && (e.status === 429 || (e.status === 403 && /quota|limit/i.test(e.message)));
}

export interface VideoDetails {
  id: string;
  durationSeconds: number | null;
  description: string;
  liveStatus: "none" | "live" | "upcoming";
  channelId: string;
  channelTitle: string;
  title: string;
  publishedAt: Date;
  thumbnailUrl: string;
}

/** ISO-8601 duration (PT1H2M3S) to seconds. */
export function parseIsoDuration(iso: string | undefined): number | null {
  if (!iso) return null;
  const m = iso.match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return null;
  const [, d, h, mi, s] = m.map((x) => Number(x ?? 0));
  return d * 86400 + h * 3600 + mi * 60 + s;
}

export async function getVideoDetails(ids: string[]): Promise<Map<string, VideoDetails>> {
  const out = new Map<string, VideoDetails>();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const data = await call("videos", { part: "snippet,contentDetails", id: batch.join(","), maxResults: "50" });
    for (const item of data.items ?? []) {
      const sn = item.snippet ?? {};
      out.set(item.id, {
        id: item.id,
        durationSeconds: parseIsoDuration(item.contentDetails?.duration),
        description: sn.description ?? "",
        liveStatus: sn.liveBroadcastContent ?? "none",
        channelId: sn.channelId ?? "",
        channelTitle: sn.channelTitle ?? "",
        title: sn.title ?? "",
        publishedAt: new Date(sn.publishedAt),
        thumbnailUrl:
          sn.thumbnails?.maxres?.url ?? sn.thumbnails?.high?.url ?? `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
      });
    }
  }
  return out;
}

export async function resolveHandle(handle: string): Promise<{ id: string; title: string } | null> {
  const data = await call("channels", { part: "snippet", forHandle: handle });
  const item = data.items?.[0];
  return item ? { id: item.id, title: item.snippet?.title ?? handle } : null;
}

/** Fallback listing when the RSS feed is unavailable: the channel's "uploads" playlist is UU + id[2:]. */
export async function listRecentUploads(channelId: string): Promise<FeedVideo[]> {
  const playlistId = "UU" + channelId.slice(2);
  const data = await call("playlistItems", { part: "snippet,contentDetails", playlistId, maxResults: "15" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped external payload
  return (data.items ?? []).map((item: Record<string, any>) => {
    const sn = item.snippet ?? {};
    const id = item.contentDetails?.videoId ?? sn.resourceId?.videoId;
    return {
      id,
      channelId,
      channelTitle: sn.channelTitle ?? "",
      title: sn.title ?? "",
      description: sn.description ?? "",
      publishedAt: new Date(item.contentDetails?.videoPublishedAt ?? sn.publishedAt),
      thumbnailUrl: sn.thumbnails?.high?.url ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      isShort: false,
    } satisfies FeedVideo;
  });
}

/** Accepts watch, youtu.be, shorts, live and embed URLs, or a bare 11-char id. */
export function parseVideoId(input: string): string | null {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\.|^m\./, "");
    if (host === "youtu.be") return u.pathname.slice(1, 12) || null;
    if (host === "youtube.com" || host === "music.youtube.com") {
      const v = u.searchParams.get("v");
      if (v && /^[\w-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
      if (m) return m[1];
    }
  } catch {
    /* not a URL */
  }
  return null;
}
