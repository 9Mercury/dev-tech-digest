import { loadChannels, settings, type ChannelConfig } from "../config";
import * as db from "../db";
import { errorMessage, sleep } from "../http";
import { ModelBusyError, QuotaExhaustedError } from "../llm/gemini";
import { summarizeDay, summarizeVideo } from "../llm/summarize";
import { getVideoDetails, isQuotaError, listRecentUploads, resolveHandle, youtubeApiEnabled } from "../youtube/api";
import { fetchChannelFeed, type FeedVideo } from "../youtube/rss";

type RunError = { scope: string; message: string };

export interface IngestStats {
  channels_ok: number;
  channels_failed: number;
  new_videos: number;
  skipped_videos: number;
  summarized: number;
  summarized_from_metadata: number;
  summary_failures: number;
  pending_after: number;
  quota_stopped: number;
  daily_digest: number;
}

/**
 * One scheduled run: discover → dedupe → enrich → summarize → daily digest.
 * Every stage catches its own errors and records them on the run, so one bad channel,
 * one bad video or an exhausted quota never stops the rest (and never blanks the page).
 */
export async function runIngest(trigger: string, log: (msg: string) => void = console.log): Promise<IngestStats> {
  await db.migrate();
  await db.closeStaleRuns();
  const runId = await db.startRun(trigger);
  const errors: RunError[] = [];
  const stats: IngestStats = {
    channels_ok: 0,
    channels_failed: 0,
    new_videos: 0,
    skipped_videos: 0,
    summarized: 0,
    summarized_from_metadata: 0,
    summary_failures: 0,
    pending_after: 0,
    quota_stopped: 0,
    daily_digest: 0,
  };

  try {
    // 1. Channels
    const channels = await resolveChannels(loadChannels(), errors, log);
    await db.deactivateChannelsExcept(channels.map((c) => c.id));

    // 2. Discover
    const cutoff = Date.now() - settings.lookbackDays * 86400_000;
    const discovered: FeedVideo[] = [];
    for (const ch of channels) {
      try {
        const vids = await discoverChannel(ch.id);
        discovered.push(...vids.filter((v) => v.publishedAt.getTime() >= cutoff && !v.isShort));
        await db.markChannelChecked(ch.id, null);
        stats.channels_ok++;
      } catch (e) {
        const msg = errorMessage(e);
        errors.push({ scope: `channel:${ch.name}`, message: msg });
        await db.markChannelChecked(ch.id, msg);
        stats.channels_failed++;
        log(`  ✗ ${ch.name}: ${msg}`);
      }
    }

    // 3. Dedupe against the DB — a video is fetched/summarized at most once.
    const known = await db.knownVideoIds(discovered.map((v) => v.id));
    const fresh = discovered.filter((v) => !known.has(v.id));
    log(`discovered ${discovered.length} recent videos, ${fresh.length} new`);

    // 4. Enrich (optional): durations, full descriptions, live status. 1 quota unit per 50 videos.
    const rows: db.NewVideo[] = [];
    let details: Awaited<ReturnType<typeof getVideoDetails>> | null = null;
    if (fresh.length && youtubeApiEnabled()) {
      try {
        details = await getVideoDetails(fresh.map((v) => v.id));
      } catch (e) {
        errors.push({
          scope: "youtube-api",
          message: `${isQuotaError(e) ? "Quota exceeded" : "Lookup failed"}; continuing with RSS data only: ${errorMessage(e)}`,
        });
      }
    }
    for (const v of fresh) {
      const d = details?.get(v.id);
      if (details && !d) continue; // deleted or private since the feed was generated
      if (d && d.liveStatus !== "none") continue; // live/upcoming: picked up again once it is a normal video
      const duration = d?.durationSeconds ?? null;
      const isShort = duration !== null && duration <= settings.shortsMaxSeconds;
      rows.push({
        id: v.id,
        channel_id: v.channelId || null,
        channel_title: v.channelTitle || d?.channelTitle || "",
        title: v.title,
        description: d?.description || v.description,
        published_at: v.publishedAt,
        thumbnail_url: d?.thumbnailUrl ?? v.thumbnailUrl,
        duration_seconds: duration,
        status: isShort ? "skipped" : "pending",
        last_error: isShort ? "YouTube Short" : null,
      });
    }
    const inserted = await db.insertNewVideos(rows);
    stats.new_videos = rows.filter((r) => r.status === "pending" && inserted.includes(r.id)).length;
    stats.skipped_videos = rows.length - stats.new_videos;

    // 5. Summarize (bounded per run; newest first)
    await summarizePending(stats, errors, log);

    // 6. Daily digest
    await maybeBuildDailyDigest(stats, errors, log);
  } catch (e) {
    errors.push({ scope: "run", message: errorMessage(e) });
    log(`run failed: ${errorMessage(e)}`);
  }

  stats.pending_after = await db.countPending().catch(() => -1);
  const fatal = errors.some((e) => e.scope === "run") || (stats.channels_ok === 0 && stats.channels_failed > 0);
  const status = fatal ? "failed" : errors.length ? "partial" : "ok";
  await db.finishRun(runId, status, { ...stats }, errors);
  log(`run ${runId} finished: ${status} ${JSON.stringify(stats)}`);
  return stats;
}

async function resolveChannels(cfgs: ChannelConfig[], errors: RunError[], log: (m: string) => void) {
  const out: { id: string; name: string }[] = [];
  for (const c of cfgs) {
    try {
      let id = c.id ?? (c.handle ? await db.cachedChannelIdForHandle(c.handle) : null);
      if (!id && c.handle) {
        if (!youtubeApiEnabled()) throw new Error("no channel id in config and no YOUTUBE_API_KEY to resolve the handle");
        id = (await resolveHandle(c.handle))?.id ?? null;
        if (!id) throw new Error(`handle ${c.handle} not found`);
      }
      if (!id) throw new Error("no id or handle");
      await db.upsertChannel({ id, handle: c.handle, name: c.name });
      out.push({ id, name: c.name });
    } catch (e) {
      errors.push({ scope: `channel:${c.name}`, message: errorMessage(e) });
      log(`  ✗ could not resolve ${c.name}: ${errorMessage(e)}`);
    }
  }
  return out;
}

/** RSS first (free); if the feed is down, fall back to the Data API uploads playlist (1 unit). */
async function discoverChannel(channelId: string): Promise<FeedVideo[]> {
  try {
    return await fetchChannelFeed(channelId);
  } catch (rssErr) {
    if (!youtubeApiEnabled()) throw rssErr;
    try {
      return await listRecentUploads(channelId);
    } catch (apiErr) {
      throw new Error(`RSS failed (${errorMessage(rssErr)}) and API fallback failed (${errorMessage(apiErr)})`);
    }
  }
}

async function summarizePending(stats: IngestStats, errors: RunError[], log: (m: string) => void) {
  if (!settings.geminiKey) {
    errors.push({ scope: "llm", message: "GEMINI_API_KEY is not set; videos stay pending" });
    return;
  }
  // Earlier transient failures (Google overload, the empty-model-list bug) must not use up a video's attempts.
  await db.resetTransientAttempts();
  const pending = await db.pendingVideos(settings.maxSummariesPerRun);
  let busyInARow = 0;
  let budget = settings.dailyVideoSecondsBudget - (await db.videoSecondsUsedToday());

  for (let i = 0; i < pending.length; i++) {
    const v = pending[i];
    const lastChance = v.attempts + 1 >= settings.maxAttempts;
    try {
      const out = await summarizeVideo(
        {
          id: v.id,
          title: v.title,
          channel: v.channel_title,
          description: v.description,
          durationSeconds: v.duration_seconds,
        },
        // Earlier attempts failed on the video itself: use the description so the card is never empty.
        { videoBudgetSeconds: Math.max(0, budget), forceMetadata: lastChance && v.attempts > 0 },
      );
      await db.saveSummary(v.id, out.summary, out.source, out.model);
      await db.recordUsage(out.model, {
        videoSeconds: out.videoSeconds,
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
      });
      budget -= out.videoSeconds;
      busyInARow = 0;
      stats.summarized++;
      if (out.source === "metadata") stats.summarized_from_metadata++;
      log(`  ✓ [${out.source}] ${v.title}`);
    } catch (e) {
      const msg = errorMessage(e);
      if (e instanceof QuotaExhaustedError) {
        // Leave the video pending (no attempt counted): it is not the video's fault.
        errors.push({ scope: "llm", message: `${msg}. Remaining videos wait for the next run.` });
        stats.quota_stopped = 1;
        log(`  ⏸ ${msg}`);
        break;
      }
      if (e instanceof ModelBusyError) {
        // Google is overloaded: keep the video pending without counting an attempt.
        await db.noteTransientError(v.id, msg);
        stats.summary_failures++;
        log(`  ⏳ ${v.title}: ${msg}`);
        if (++busyInARow >= 3) {
          errors.push({ scope: "llm", message: "Gemini is overloaded right now; remaining videos wait for the next run." });
          break;
        }
        if (i < pending.length - 1) await sleep(settings.llmDelayMs * 2);
        continue;
      }
      stats.summary_failures++;
      await db.recordFailure(v.id, msg, lastChance ? "failed" : "pending");
      errors.push({ scope: `video:${v.id}`, message: msg });
      log(`  ✗ ${v.title}: ${msg}`);
    }
    if (i < pending.length - 1) await sleep(settings.llmDelayMs);
  }
}

async function maybeBuildDailyDigest(stats: IngestStats, errors: RunError[], log: (m: string) => void) {
  if (!settings.geminiKey || stats.quota_stopped) return;
  const latest = await db.latestDailyDigest();
  const today = new Date().toISOString().slice(0, 10);
  if (latest?.day === today && stats.summarized === 0) return; // nothing new since the last one
  const recent = await db.summarizedSince(24);
  if (recent.length < 2) return;
  try {
    const d = await summarizeDay(
      recent.map((v) => ({
        id: v.id,
        channel: v.channel_title,
        title: v.title,
        tldr: v.summary?.tldr ?? "",
        topic: v.summary?.topic ?? "other",
      })),
    );
    await db.saveDailyDigest(today, { headline: d.headline, bullets: d.bullets, video_ids: d.video_ids });
    await db.recordUsage(d.model, { inputTokens: d.inputTokens, outputTokens: d.outputTokens });
    stats.daily_digest = 1;
    log(`  ✓ daily digest: ${d.headline}`);
  } catch (e) {
    errors.push({ scope: "daily-digest", message: errorMessage(e) });
  }
}
