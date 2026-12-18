import { settings } from "../config";
import { DailyDigestSchema, SummarySchema, type DailyDigest, type Summary, type SummarySource } from "../types";
import {
  BadOutputError,
  ModelBusyError,
  ModelNotFoundError,
  QuotaExhaustedError,
  VideoInputError,
  generate,
  type GenerateResult,
} from "./gemini";
import {
  DAILY_RESPONSE_SCHEMA,
  DAILY_SYSTEM_PROMPT,
  SUMMARY_RESPONSE_SCHEMA,
  SUMMARY_SYSTEM_PROMPT,
  metadataUserPrompt,
  videoUserPrompt,
} from "./prompt";

export interface VideoInput {
  id: string;
  title: string;
  channel: string;
  description: string;
  durationSeconds: number | null;
}

export interface SummarizeOutcome {
  summary: Summary;
  source: SummarySource;
  model: string;
  /** Seconds of video actually sent to Gemini (for the daily budget). 0 for metadata summaries. */
  videoSeconds: number;
  inputTokens: number;
  outputTokens: number;
}

/** When we do not know the duration (no YouTube API key), assume a typical dev video for budgeting. */
const UNKNOWN_DURATION_ESTIMATE = 15 * 60;

/**
 * Summarize one video. Strategy, in order:
 *  1. Send the YouTube URL to Gemini so it watches/listens to the video itself (works without captions).
 *     Long videos are clipped to the first MAX_VIDEO_MINUTES and marked "video-partial".
 *  2. If the video can't be used (private, too long for the daily budget, processing error),
 *     summarize from title + description and mark the summary "metadata" so the UI can say so.
 * Models are tried in GEMINI_MODELS order; a missing model or exhausted quota falls through to the next.
 */
export async function summarizeVideo(
  v: VideoInput,
  opts: { videoBudgetSeconds: number; forceMetadata?: boolean },
): Promise<SummarizeOutcome> {
  const maxSeconds = settings.maxVideoMinutes * 60;
  const duration = v.durationSeconds ?? UNKNOWN_DURATION_ESTIMATE;
  const clipped = duration > maxSeconds;
  const secondsToSend = Math.min(duration, maxSeconds);
  const useVideo = !opts.forceMetadata && secondsToSend <= opts.videoBudgetSeconds;

  if (useVideo) {
    const clip = clipped ? { startOffset: "0s", endOffset: `${maxSeconds}s` } : {};
    const prompt = {
      text: videoUserPrompt({
        title: v.title,
        channel: v.channel,
        description: v.description,
        partialMinutes: clipped ? settings.maxVideoMinutes : undefined,
      }),
    };
    const call = (videoMetadata?: { fps?: number; startOffset?: string; endOffset?: string }) =>
      withModels((model) =>
        generate({
          model,
          system: SUMMARY_SYSTEM_PROMPT,
          parts: [{ fileData: { fileUri: `https://www.youtube.com/watch?v=${v.id}` }, videoMetadata }, prompt],
          responseSchema: SUMMARY_RESPONSE_SCHEMA,
          lowMediaResolution: true,
        }),
      );
    try {
      let res: GenerateResult;
      try {
        // Low frame rate: dev videos are mostly talking + screens and the audio carries the content,
        // so 1 frame per 5s cuts video tokens a lot with little quality loss (see README: cost control).
        res = await call({ fps: 0.2, ...clip });
      } catch (e) {
        // Some models reject custom fps for YouTube input; retry once with default sampling.
        if (!(e instanceof VideoInputError)) throw e;
        res = await call(clipped ? clip : undefined);
      }
      const summary = cleanSummary(parseSummary(res.text), v, "video");
      return {
        summary,
        source: clipped ? "video-partial" : "video",
        model: res.model,
        videoSeconds: secondsToSend,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      };
    } catch (e) {
      // Only video-specific problems fall back to metadata; quota/key errors propagate.
      if (!(e instanceof VideoInputError || e instanceof BadOutputError)) throw e;
    }
  }

  const res = await withModels((model) =>
    generate({
      model,
      system: SUMMARY_SYSTEM_PROMPT,
      parts: [{ text: metadataUserPrompt(v) }],
      responseSchema: SUMMARY_RESPONSE_SCHEMA,
    }),
  );
  return {
    summary: cleanSummary(parseSummary(res.text), v, "metadata"),
    source: "metadata",
    model: res.model,
    videoSeconds: 0,
    inputTokens: res.inputTokens,
    outputTokens: res.outputTokens,
  };
}

/** Try each configured model until one works. Missing models and exhausted quotas fall through. */
async function withModels(fn: (model: string) => Promise<GenerateResult>): Promise<GenerateResult> {
  const models = settings.geminiModels;
  let lastErr: unknown;
  for (const model of models) {
    try {
      return await fn(model);
    } catch (e) {
      lastErr = e;
      if (e instanceof ModelNotFoundError || e instanceof QuotaExhaustedError || e instanceof ModelBusyError) continue;
      throw e;
    }
  }
  if (lastErr === undefined) throw new Error("No Gemini models configured (GEMINI_MODELS)");
  if (lastErr instanceof QuotaExhaustedError) {
    throw new QuotaExhaustedError(`All Gemini models are out of quota (${models.join(", ")})`);
  }
  if (lastErr instanceof ModelBusyError) {
    throw new ModelBusyError(`All Gemini models are busy right now (${models.join(", ")}): ${lastErr.message}`);
  }
  throw lastErr;
}

export function parseSummary(text: string): Summary {
  let json: unknown;
  try {
    json = JSON.parse(stripFences(text));
  } catch {
    throw new BadOutputError("Model output was not valid JSON");
  }
  // Be lenient on counts the model sometimes overshoots, strict on everything else.
  if (json && typeof json === "object" && Array.isArray((json as Summary).key_points)) {
    (json as Summary).key_points = (json as Summary).key_points.slice(0, 5);
  }
  const parsed = SummarySchema.safeParse(json);
  if (!parsed.success) throw new BadOutputError(`Summary failed validation: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

function stripFences(s: string) {
  return s.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Hallucination guard on tool/model names:
 *  - dedupe, and drop the channel's own name
 *  - every mention must carry evidence
 *  - metadata-only summaries may only mention names that literally occur in the title/description
 */
export function cleanSummary(s: Summary, v: VideoInput, mode: "video" | "metadata"): Summary {
  const haystack = norm(`${v.title} ${v.description}`);
  const channel = norm(v.channel);
  const seen = new Set<string>();
  const mentions = s.mentions.filter((m) => {
    const key = norm(m.name);
    if (!key || seen.has(key) || key === channel) return false;
    if (!m.evidence?.trim()) return false;
    if (mode === "metadata" && !haystack.includes(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ...s,
    tldr: s.tldr.trim().replace(/^(in this video,?\s*)/i, ""),
    key_points: s.key_points.map((p) => p.trim().replace(/^[-•*]\s*/, "")),
    mentions,
  };
}

/** "What happened today": one cheap text-only call over the day's TL;DRs. */
export async function summarizeDay(
  items: { id: string; channel: string; title: string; tldr: string; topic: string }[],
): Promise<DailyDigest & { model: string; inputTokens: number; outputTokens: number }> {
  const list = items.map((i, n) => `${n + 1}. [${i.topic}] ${i.channel} — ${i.title}: ${i.tldr}`).join("\n");
  const res = await withModels((model) =>
    generate({
      model,
      system: DAILY_SYSTEM_PROMPT,
      parts: [{ text: `Today's videos:\n${list}` }],
      responseSchema: DAILY_RESPONSE_SCHEMA,
      temperature: 0.3,
    }),
  );
  let json: unknown;
  try {
    json = JSON.parse(stripFences(res.text));
  } catch {
    throw new BadOutputError("Daily digest output was not valid JSON");
  }
  const parsed = DailyDigestSchema.safeParse(json);
  if (!parsed.success) throw new BadOutputError("Daily digest failed validation");
  return {
    ...parsed.data,
    video_ids: items.map((i) => i.id),
    model: res.model,
    inputTokens: res.inputTokens,
    outputTokens: res.outputTokens,
  };
}
