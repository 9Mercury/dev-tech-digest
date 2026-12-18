import { settings } from "../config";
import { HttpError, fetchWithRetry, sleep } from "../http";

/**
 * Thin REST client for the Gemini API (generateContent). We use REST instead of the SDK to keep
 * error handling explicit: every failure is classified so the pipeline can choose a fallback.
 */

const BASE = "https://generativelanguage.googleapis.com/v1beta";

/** Daily / long-window quota is gone for this model: stop sending, try the next model or the next run. */
export class QuotaExhaustedError extends Error {
  name = "QuotaExhaustedError";
}
/** Gemini could not use the video itself (private, too long, region-locked, processing error). */
export class VideoInputError extends Error {
  name = "VideoInputError";
}
/** Google-side overload or outage (500/503/504): transient, not the video's fault. Try another model. */
export class ModelBusyError extends Error {
  name = "ModelBusyError";
}
/** Model id unknown or retired for this key. */
export class ModelNotFoundError extends Error {
  name = "ModelNotFoundError";
}
/** Response was empty, blocked, or not valid JSON for our schema. */
export class BadOutputError extends Error {
  name = "BadOutputError";
}

export type Part =
  | { text: string }
  | {
      fileData: { fileUri: string; mimeType?: string };
      videoMetadata?: { startOffset?: string; endOffset?: string; fps?: number };
    };

export interface GenerateRequest {
  model: string;
  system: string;
  parts: Part[];
  /** OpenAPI-subset schema; Gemini constrains decoding to it. */
  responseSchema: Record<string, unknown>;
  temperature?: number;
  lowMediaResolution?: boolean;
}

export interface GenerateResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

function parseRetryDelaySeconds(body: string): number | null {
  const m = body.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/);
  return m ? Number(m[1]) : null;
}

export async function generate(req: GenerateRequest): Promise<GenerateResult> {
  if (!settings.geminiKey) throw new Error("GEMINI_API_KEY is not set");
  const body = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [{ role: "user", parts: req.parts }],
    generationConfig: {
      temperature: req.temperature ?? 0.2,
      responseMimeType: "application/json",
      responseSchema: req.responseSchema,
      maxOutputTokens: 8192,
      ...(req.lowMediaResolution ? { mediaResolution: "MEDIA_RESOLUTION_LOW" } : {}),
    },
  };

  // One in-process retry for short rate-limit waits (per-minute limits); anything longer is a quota stop.
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetchWithRetry(`${BASE}/models/${encodeURIComponent(req.model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": settings.geminiKey },
      body: JSON.stringify(body),
      timeoutMs: 180_000, // video understanding can take a while
      retries: 1,
    });
    const text = await res.text();

    if (res.ok) return extract(text, req.model);

    const status = res.status;
    if (status === 429) {
      const wait = parseRetryDelaySeconds(text);
      const perDay = /per.?day|PerDay|daily/i.test(text);
      if (!perDay && attempt === 0 && wait !== null && wait <= 65) {
        await sleep((wait + 1) * 1000);
        continue;
      }
      throw new QuotaExhaustedError(`Gemini quota exhausted for ${req.model}${perDay ? " (daily limit)" : ""}`);
    }
    if (status >= 500) throw new ModelBusyError(`Gemini ${req.model} is busy (HTTP ${status}): ${shortApiMessage(text)}`);
    if (status === 404) throw new ModelNotFoundError(`Model ${req.model} is not available for this key`);
    if (status === 400 && req.parts.some((p) => "fileData" in p)) {
      throw new VideoInputError(`Gemini could not process the video: ${shortApiMessage(text)}`);
    }
    if (status === 403 && /PERMISSION_DENIED|API key/i.test(text)) {
      throw new HttpError(status, `Gemini rejected the API key: ${shortApiMessage(text)}`);
    }
    throw new HttpError(status, `Gemini HTTP ${status}: ${shortApiMessage(text)}`, text);
  }
  throw new QuotaExhaustedError(`Gemini rate limit persisted for ${req.model}`);
}

function shortApiMessage(body: string): string {
  try {
    return JSON.parse(body)?.error?.message?.slice(0, 200) ?? body.slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}

function extract(raw: string, model: string): GenerateResult {
  const data = JSON.parse(raw);
  const cand = data.candidates?.[0];
  if (!cand) {
    const reason = data.promptFeedback?.blockReason;
    throw new BadOutputError(`Gemini returned no candidates${reason ? ` (blocked: ${reason})` : ""}`);
  }
  // Thinking models may emit thought parts; keep only the answer.
  const text = (cand.content?.parts ?? [])
    .filter((p: { thought?: boolean; text?: string }) => !p.thought && typeof p.text === "string")
    .map((p: { text: string }) => p.text)
    .join("");
  if (!text.trim()) throw new BadOutputError(`Gemini returned an empty answer (finishReason: ${cand.finishReason})`);
  return {
    text,
    model: data.modelVersion ?? model,
    inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

/** Lists models this key can call — used by `npm run check:gemini` to pick GEMINI_MODELS. */
export async function listModels(): Promise<string[]> {
  const res = await fetchWithRetry(`${BASE}/models?pageSize=200`, {
    headers: { "x-goog-api-key": settings.geminiKey },
  });
  if (!res.ok) throw new HttpError(res.status, `ListModels failed: HTTP ${res.status} ${await res.text()}`);
  const data = await res.json();
  return (data.models ?? [])
    .filter((m: { supportedGenerationMethods?: string[] }) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m: { name: string }) => m.name.replace(/^models\//, ""));
}
