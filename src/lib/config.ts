import { z } from "zod";
import channelsFile from "../../config/channels.json";

/** One tracked YouTube channel. `id` is optional; `handle` is the fallback key. */
export const ChannelConfigSchema = z
  .object({
    handle: z.string().startsWith("@").optional(),
    id: z.string().regex(/^UC[\w-]{22}$/).optional(),
    name: z.string().min(1),
  })
  .refine((c) => c.handle || c.id, { message: "each channel needs a handle or an id" });

export type ChannelConfig = z.infer<typeof ChannelConfigSchema>;

/**
 * Channel list. Source order: CHANNELS_JSON env var (if set), else config/channels.json.
 * Both are data, not code, so adding or removing a channel never needs a code change.
 */
export function loadChannels(): ChannelConfig[] {
  const raw = process.env.CHANNELS_JSON?.trim();
  const parsed = raw ? JSON.parse(raw) : channelsFile;
  const list = Array.isArray(parsed) ? parsed : parsed.channels;
  return z.array(ChannelConfigSchema).min(1).parse(list);
}

function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Runtime knobs. Every limit lives here so cost and quota behaviour is easy to reason about. */
export const settings = {
  get databaseUrl() {
    return process.env.DATABASE_URL ?? "";
  },
  get geminiKey() {
    return process.env.GEMINI_API_KEY ?? "";
  },
  get youtubeKey() {
    return process.env.YOUTUBE_API_KEY ?? "";
  },
  /** Tried in order; on "model not found" or a hard quota error we fall through to the next. */
  get geminiModels(): string[] {
    // `||` not `??`: GitHub Actions passes unset repository variables as empty strings.
    const list = (process.env.GEMINI_MODELS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return list.length ? list : ["gemini-flash-latest", "gemini-flash-lite-latest"];
  },
  /** Only videos newer than this are ingested (keeps the first run from backfilling months). */
  lookbackDays: int("LOOKBACK_DAYS", 7),
  /** Max LLM summaries per scheduled run, to stay well under free-tier RPM/RPD. */
  maxSummariesPerRun: int("MAX_SUMMARIES_PER_RUN", 12),
  /** Pause between LLM calls (ms) — free tiers allow only a few requests per minute. */
  llmDelayMs: int("LLM_DELAY_MS", 7000),
  /** Daily budget of video seconds sent to Gemini as video input (free tier caps YouTube input). */
  dailyVideoSecondsBudget: int("DAILY_VIDEO_SECONDS_BUDGET", 6 * 3600),
  /** Videos longer than this are summarized from their first N minutes + description. */
  maxVideoMinutes: int("MAX_VIDEO_MINUTES", 45),
  /** After this many failed attempts a video falls back to a description-only summary. */
  maxAttempts: int("MAX_ATTEMPTS", 3),
  /** Videos at or below this length are treated as Shorts and skipped. */
  shortsMaxSeconds: int("SHORTS_MAX_SECONDS", 75),
  /** On-demand "paste a URL" requests per IP per hour, and globally per day. */
  onDemandPerIpPerHour: int("ON_DEMAND_PER_IP_PER_HOUR", 5),
  onDemandPerDay: int("ON_DEMAND_PER_DAY", 40),
};
