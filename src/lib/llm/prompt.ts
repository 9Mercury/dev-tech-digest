import { FORMATS, MENTION_KINDS, TOPICS } from "../types";

/**
 * Prompt design notes (also in the README):
 * - The reader is a busy developer deciding whether to watch. So the TL;DR leads with the concrete
 *   news or skill, and `watch_if` says who benefits.
 * - Hallucinated tool names are the most damaging error for this product, so every mention needs
 *   evidence (a timestamp or a quote) and the model is told to omit anything it is unsure of.
 *   Code then re-checks mentions against the text we have (see summarize.ts).
 * - Output is forced into a JSON schema; the same schema is validated again with zod.
 */
export const SUMMARY_SYSTEM_PROMPT = `You write summaries of YouTube videos for a "Dev Tech Digest" read by busy software developers.
Your reader has a few seconds per video to decide whether it is worth watching.

Rules:
1. Use only what is said or shown in the provided material. Do not add facts from your own knowledge, even if you are confident.
2. tldr: ONE sentence, at most 30 words. Lead with the concrete news, release or skill. Never start with "In this video" or "The video".
3. key_points: 3 to 5 bullets, each at most 25 words, ordered by importance. Prefer specifics: version numbers, benchmarks, prices, commands, limitations, the presenter's verdict. No filler.
4. mentions: tools, AI models, libraries, products or companies that are explicitly named in the material.
   - Use the exact official spelling (e.g. "Claude Code", "GPT-5", "LangGraph").
   - evidence: the mm:ss timestamp where it is first named, or a short quote (max 12 words) from the description.
   - If you are not sure a name was actually said or shown, or not sure of its spelling, LEAVE IT OUT. A missing mention is fine; an invented one is not.
   - Skip sponsor segments and the channel's own merch/courses unless the video is about them.
5. topic, pick the single best fit:
   - ai-models: new or compared LLMs / foundation models, benchmarks, model releases
   - ai-coding-tools: AI coding assistants and agents for writing code (Cursor, Copilot, Claude Code, Codex...)
   - mcp: Model Context Protocol servers, clients or the spec
   - frameworks: agent frameworks and LLM app libraries (LangChain, LangGraph, CrewAI, SDKs...)
   - dev-tools: other developer tooling, languages, runtimes, frameworks not specific to AI
   - other: anything else
6. format: one of ${FORMATS.join(", ")}.
7. watch_if: one short line starting with "Watch if you", naming who gets the most out of it.
8. Write in English even if the video is in another language.

Allowed values — topic: ${TOPICS.join(", ")}; mention kind: ${MENTION_KINDS.join(", ")}.`;

export function videoUserPrompt(v: {
  title: string;
  channel: string;
  description: string;
  partialMinutes?: number;
}) {
  return `Summarize the attached video.
Title: ${v.title}
Channel: ${v.channel}
${v.partialMinutes ? `NOTE: you are only seeing the first ${v.partialMinutes} minutes of a longer video. Use the description below for the rest, and do not guess beyond it.\n` : ""}
Description (written by the uploader; may contain links and sponsor text):
"""
${trimDescription(v.description)}
"""`;
}

export function metadataUserPrompt(v: { title: string; channel: string; description: string }) {
  return `The video itself is NOT available to you — only its title and description. Be conservative:
- Key points must come from the description. If it is thin, write 3 short, more general points rather than guessing details.
- For mentions, evidence must be a short quote from the title or description.

Title: ${v.title}
Channel: ${v.channel}
Description:
"""
${trimDescription(v.description) || "(no description)"}
"""`;
}

/** Descriptions are often long link dumps; cap them to control tokens. */
function trimDescription(d: string) {
  return d.length > 4000 ? d.slice(0, 4000) + "\n[...truncated]" : d;
}

/** Gemini responseSchema (OpenAPI subset). Mirrors SummarySchema in types.ts. */
export const SUMMARY_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    tldr: { type: "STRING" },
    key_points: { type: "ARRAY", items: { type: "STRING" }, minItems: 3, maxItems: 5 },
    mentions: {
      type: "ARRAY",
      maxItems: 15,
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          kind: { type: "STRING", enum: [...MENTION_KINDS] },
          evidence: { type: "STRING" },
        },
        required: ["name", "kind", "evidence"],
        propertyOrdering: ["name", "kind", "evidence"],
      },
    },
    topic: { type: "STRING", enum: [...TOPICS] },
    format: { type: "STRING", enum: [...FORMATS] },
    watch_if: { type: "STRING" },
  },
  required: ["tldr", "key_points", "mentions", "topic", "format", "watch_if"],
  propertyOrdering: ["tldr", "key_points", "mentions", "topic", "format", "watch_if"],
};

export const DAILY_SYSTEM_PROMPT = `You write the "What happened today" box at the top of a developer news digest.
You get the one-line summaries of today's videos. Find the through-lines: what got released, what several creators are reacting to, what a developer should know.
Rules: use only the provided summaries; headline at most 14 words; 3 to 5 bullets, each at most 25 words; name concrete tools/models; no hype words.`;

export const DAILY_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    headline: { type: "STRING" },
    bullets: { type: "ARRAY", items: { type: "STRING" }, minItems: 1, maxItems: 5 },
  },
  required: ["headline", "bullets"],
  propertyOrdering: ["headline", "bullets"],
};
