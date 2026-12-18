import { z } from "zod";

export const TOPICS = ["ai-models", "ai-coding-tools", "mcp", "frameworks", "dev-tools", "other"] as const;
export type Topic = (typeof TOPICS)[number];

export const TOPIC_LABELS: Record<Topic, string> = {
  "ai-models": "AI models",
  "ai-coding-tools": "AI coding tools",
  mcp: "MCP",
  frameworks: "Agents & frameworks",
  "dev-tools": "Dev tooling",
  other: "Other",
};

export const FORMATS = ["news", "tutorial", "review", "deep-dive", "opinion", "interview", "demo"] as const;
export type Format = (typeof FORMATS)[number];

export const MENTION_KINDS = ["model", "tool", "library", "product", "company"] as const;

/** The structured summary the LLM must return. Validated with zod before it is stored. */
export const SummarySchema = z.object({
  tldr: z.string().min(10).max(300),
  key_points: z.array(z.string().min(3).max(300)).min(3).max(5),
  mentions: z
    .array(
      z.object({
        name: z.string().min(1).max(60),
        kind: z.enum(MENTION_KINDS).catch("tool"),
        /** mm:ss where it appears, or a short quote from the description — our anti-hallucination hook. */
        evidence: z.string().max(160).optional().default(""),
      }),
    )
    .max(15),
  topic: z.enum(TOPICS).catch("other"),
  format: z.enum(FORMATS).catch("news"),
  /** One line: who should actually watch this. Helps the "decide in seconds" UX. */
  watch_if: z.string().max(200).optional().default(""),
});
export type Summary = z.infer<typeof SummarySchema>;

/** `video`: Gemini watched the video. `metadata`: only title + description were available. */
export type SummarySource = "video" | "video-partial" | "metadata";

export type VideoStatus = "pending" | "summarized" | "failed" | "skipped";

export interface VideoRow {
  id: string;
  channel_id: string | null;
  channel_title: string;
  title: string;
  description: string;
  published_at: Date;
  thumbnail_url: string;
  duration_seconds: number | null;
  status: VideoStatus;
  attempts: number;
  last_error: string | null;
  summary: Summary | null;
  summary_source: SummarySource | null;
  model: string | null;
  origin: "feed" | "on_demand";
  summarized_at: Date | null;
}

export interface DailyDigest {
  headline: string;
  bullets: string[];
  video_ids: string[];
}

export const DailyDigestSchema = z.object({
  headline: z.string().min(5).max(200),
  bullets: z.array(z.string().min(5).max(300)).min(1).max(6),
});
