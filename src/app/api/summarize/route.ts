import { createHash } from "node:crypto";
import { settings } from "@/lib/config";
import * as db from "@/lib/db";
import { toItem } from "@/lib/digest";
import { errorMessage, fetchWithRetry } from "@/lib/http";
import { ModelBusyError, QuotaExhaustedError } from "@/lib/llm/gemini";
import { summarizeVideo } from "@/lib/llm/summarize";
import { getVideoDetails, parseVideoId, youtubeApiEnabled } from "@/lib/youtube/api";

/**
 * Video understanding usually takes 15-90s but can run longer when Gemini is busy and we retry or
 * switch models. 300s is the Vercel Hobby maximum (Fluid compute); we give up cleanly at 270s so the
 * user gets a readable message instead of the platform's bare 504.
 */
export const maxDuration = 300;
const SOFT_DEADLINE_MS = 270_000;

class DeadlineError extends Error {
  name = "DeadlineError";
}
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new DeadlineError("deadline")), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

const fail = (status: number, error: string) => Response.json({ error }, { status });

/**
 * POST /api/summarize { url } — the "paste a URL" bonus.
 * Re-uses the same summarizer as the scheduled job; results are stored, so the same video is
 * never summarized twice, and requests are rate-limited per IP and per day to protect the free quota.
 */
export async function POST(req: Request) {
  const started = Date.now();
  let url = "";
  try {
    url = String((await req.json())?.url ?? "");
  } catch {
    return fail(400, "Send JSON like { \"url\": \"https://www.youtube.com/watch?v=...\" }.");
  }
  const id = parseVideoId(url);
  if (!id) return fail(400, "That doesn't look like a YouTube video link.");
  if (!settings.databaseUrl || !settings.geminiKey) return fail(503, "Summaries aren't configured on this server.");

  try {
    await db.migrate();
    const existing = await db.getVideo(id);
    if (existing?.status === "summarized") return Response.json({ item: toItem(existing), cached: true });

    const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
    const ipHash = createHash("sha256").update(ip + (process.env.IP_HASH_SALT ?? "digest")).digest("hex").slice(0, 32);
    const counts = await db.onDemandCounts(ipHash);
    if (counts.ipLastHour >= settings.onDemandPerIpPerHour) {
      return fail(429, `You've summarized ${settings.onDemandPerIpPerHour} videos this hour. Try again in a little while.`);
    }
    if (counts.today >= settings.onDemandPerDay) {
      return fail(429, "The daily limit for on-demand summaries is reached. The scheduled digest keeps updating.");
    }

    const meta = existing ? null : await lookupVideo(id);
    if (!existing && !meta) return fail(404, "Couldn't find that video. It may be private, deleted or age-restricted.");
    if (meta) {
      await db.insertNewVideos([{ ...meta, origin: "on_demand" }]);
    }
    const row = (await db.getVideo(id))!;
    await db.logOnDemand(ipHash, id);

    const budget = settings.dailyVideoSecondsBudget - (await db.videoSecondsUsedToday());
    const out = await withDeadline(
      summarizeVideo(
        {
          id,
          title: row.title,
          channel: row.channel_title,
          description: row.description,
          durationSeconds: row.duration_seconds,
        },
        { videoBudgetSeconds: Math.max(0, budget) },
      ),
      SOFT_DEADLINE_MS - (Date.now() - started),
    );
    await db.saveSummary(id, out.summary, out.source, out.model);
    await db.recordUsage(out.model, { videoSeconds: out.videoSeconds, inputTokens: out.inputTokens, outputTokens: out.outputTokens });
    return Response.json({ item: toItem((await db.getVideo(id))!), cached: false });
  } catch (e) {
    if (e instanceof DeadlineError) {
      return fail(504, "This video is taking longer than usual to summarize (Gemini is busy or the video is long). Try again in a minute.");
    }
    if (e instanceof ModelBusyError) {
      return fail(503, "Gemini is overloaded right now. Try again in a minute.");
    }
    if (e instanceof QuotaExhaustedError) {
      return fail(503, "The free AI quota for today is used up, so new summaries are paused. It resets at midnight Pacific time.");
    }
    console.error("on-demand summarize failed:", errorMessage(e));
    await db.recordFailure(id, errorMessage(e), "failed").catch(() => {});
    return fail(502, "The summary couldn't be generated right now. Try again in a minute.");
  }
}

/** Data API if we have a key (gives duration + full description), otherwise YouTube's public oEmbed. */
async function lookupVideo(id: string): Promise<db.NewVideo | null> {
  if (youtubeApiEnabled()) {
    try {
      const d = (await getVideoDetails([id])).get(id);
      if (!d) return null;
      return {
        id,
        channel_id: d.channelId,
        channel_title: d.channelTitle,
        title: d.title,
        description: d.description,
        published_at: d.publishedAt,
        thumbnail_url: d.thumbnailUrl,
        duration_seconds: d.durationSeconds,
      };
    } catch {
      /* fall through to oEmbed */
    }
  }
  const res = await fetchWithRetry(
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`,
    { retries: 1 },
  );
  if (!res.ok) return null;
  const o = await res.json();
  return {
    id,
    channel_id: null,
    channel_title: o.author_name ?? "",
    title: o.title ?? id,
    description: "",
    published_at: new Date(),
    thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration_seconds: null,
  };
}
