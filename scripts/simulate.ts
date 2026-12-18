/**
 * Offline end-to-end test of the ingest pipeline against a real Postgres, with YouTube and Gemini
 * replaced by fakes that also produce the failures we have to survive:
 *   - one channel's RSS feed returns 500 (and there is no API key → channel error recorded)
 *   - one video makes Gemini reject the video input (400) → description-only summary
 *   - one response is invalid JSON → falls back, then retried next run
 *   - the Nth Gemini call returns 429 "per day" → run stops summarizing, videos stay pending
 *
 *   DATABASE_URL=postgres://... npm run simulate
 * Never point this at your production database: it writes fake summaries.
 */
import { closeDb, sql } from "@/lib/db";
import { runIngest } from "@/lib/ingest/pipeline";

if (/neon\.tech|vercel/i.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to simulate against what looks like a production database.");
  process.exit(1);
}

process.env.GEMINI_API_KEY ||= "fake-key";
process.env.LLM_DELAY_MS = "1";
process.env.CHANNELS_JSON = JSON.stringify([
  { name: "Fake AI News", handle: "@fakeai", id: "UCaaaaaaaaaaaaaaaaaaaaaa" },
  { name: "Fake Dev Tools", handle: "@fakedev", id: "UCbbbbbbbbbbbbbbbbbbbbbb" },
  { name: "Broken Channel", handle: "@broken", id: "UCcccccccccccccccccccccc" },
]);

const QUOTA_AFTER = Number(process.env.SIM_QUOTA_AFTER ?? 9);
let geminiCalls = 0;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

const VIDEOS: Record<string, { id: string; title: string; desc: string; h: number; short?: boolean }[]> = {
  UCaaaaaaaaaaaaaaaaaaaaaa: [
    { id: "aaaaaaaaaa1", title: "Claude Opus 5.5 vs GPT-6: real coding benchmarks", desc: "We test Claude Opus 5.5 and GPT-6 on SWE-bench style tasks.", h: 2 },
    { id: "aaaaaaaaaa2", title: "Gemini 3.5 Flash is absurdly cheap", desc: "Pricing breakdown of Gemini 3.5 Flash.", h: 9 },
    { id: "aaaaaaaaaa3", title: "This MCP server lets agents use your browser", desc: "Playwright MCP walkthrough.", h: 20 },
    { id: "aaaaaaaaaa4", title: "Quick tip #shorts", desc: "", h: 3, short: true },
    { id: "aaaaaaaaaa5", title: "Old video outside the lookback", desc: "", h: 24 * 30 },
  ],
  UCbbbbbbbbbbbbbbbbbbbbbb: [
    { id: "bbbbbbbbbb1", title: "Bun 2.0 changes everything (again)", desc: "Bun 2.0 release notes: new bundler, faster installs.", h: 5 },
    { id: "bbbbbbbbbb2", title: "Private video that Gemini can't open", desc: "Building agents with LangGraph and the OpenAI Agents SDK.", h: 30 },
    { id: "bbbbbbbbbb3", title: "Cursor 3 background agents review", desc: "Cursor 3 adds background agents. Is it worth it?", h: 40 },
    { id: "bbbbbbbbbb4", title: "Model returns garbage on this one", desc: "Vite 8 + Rolldown deep dive.", h: 50 },
  ],
};

function rss(channelId: string) {
  const entries = (VIDEOS[channelId] ?? [])
    .map(
      (v) => `<entry>
  <yt:videoId>${v.id}</yt:videoId><yt:channelId>${channelId}</yt:channelId>
  <title>${v.title}</title>
  <link rel="alternate" href="https://www.youtube.com/${v.short ? "shorts/" + v.id : "watch?v=" + v.id}"/>
  <author><name>${channelId.startsWith("UCa") ? "Fake AI News" : "Fake Dev Tools"}</name></author>
  <published>${hoursAgo(v.h)}</published>
  <media:group><media:title>${v.title}</media:title>
    <media:thumbnail url="https://i.ytimg.com/vi/${v.id}/hqdefault.jpg" width="480" height="360"/>
    <media:description>${v.desc}</media:description></media:group>
</entry>`,
    )
    .join("\n");
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom"><title>x</title>${entries}</feed>`;
}

function fakeSummary(title: string, metadataOnly: boolean) {
  const name = title.split(/[:(]| is | vs | lets | changes| review/)[0].trim();
  return {
    tldr: `${name} gets a hands-on look, with concrete numbers and a clear verdict for working developers.`,
    key_points: [
      `${name} is the main subject; the presenter walks through what changed.`,
      "Benchmarks shown on screen favour the new release on speed, less so on accuracy.",
      "Setup takes under five minutes using the official CLI.",
      ...(metadataOnly ? [] : ["The presenter recommends waiting a week before switching production work."]),
    ],
    mentions: [
      { name, kind: "tool", evidence: metadataOnly ? `"${name}"` : "01:12" },
      { name: "TotallyInventedTool", kind: "tool", evidence: metadataOnly ? "" : "" }, // must be dropped
      ...(metadataOnly ? [{ name: "HallucinatedLib", kind: "library", evidence: '"HallucinatedLib"' }] : []),
    ],
    topic: /mcp/i.test(title) ? "mcp" : /cursor|claude|copilot/i.test(title) ? "ai-coding-tools" : /gemini|gpt/i.test(title) ? "ai-models" : /langgraph|agents sdk/i.test(title) ? "frameworks" : "dev-tools",
    format: "review",
    watch_if: "Watch if you are deciding whether to adopt it this month.",
  };
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  if (url.hostname === "www.youtube.com" && url.pathname === "/feeds/videos.xml") {
    const id = url.searchParams.get("channel_id")!;
    if (id.startsWith("UCc")) return new Response("oops", { status: 500 });
    return new Response(rss(id), { status: 200 });
  }
  if (url.hostname === "generativelanguage.googleapis.com") {
    geminiCalls++;
    const body = JSON.parse(String(init?.body ?? "{}"));
    const parts = body.contents?.[0]?.parts ?? [];
    const video = parts.find((p: { fileData?: unknown }) => p.fileData);
    const text: string = parts.find((p: { text?: string }) => p.text)?.text ?? "";
    if (geminiCalls > QUOTA_AFTER) {
      return json({ error: { code: 429, message: "Quota exceeded for metric: generate_content_free_tier_requests, limit: GenerateRequestsPerDayPerProjectPerModel-FreeTier" } }, 429);
    }
    // Google overload on the primary model for one video: must fall through to the next model.
    if (url.pathname.includes("gemini-flash-latest") && text.includes("Bun 2.0")) {
      return json({ error: { code: 503, message: "This model is currently experiencing high demand." } }, 503);
    }
    if (video && video.fileData.fileUri.includes("bbbbbbbbbb2")) {
      return json({ error: { code: 400, message: "The video is private or unavailable." } }, 400);
    }
    if (text.includes("Model returns garbage")) {
      return json({ candidates: [{ content: { parts: [{ text: "{not json" }] }, finishReason: "STOP" }] });
    }
    if (body.systemInstruction?.parts?.[0]?.text?.includes("What happened today")) {
      return json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ headline: "Model wars heat up while JS tooling gets faster", bullets: ["Claude Opus 5.5 and GPT-6 go head to head on coding benchmarks.", "Gemini 3.5 Flash pricing undercuts rivals.", "Bun 2.0 ships a new bundler."] }) }] } }],
        usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 80 },
      });
    }
    const title = text.match(/Title: (.*)/)?.[1] ?? "Unknown";
    return json({
      candidates: [{ content: { parts: [{ text: JSON.stringify(fakeSummary(title, !video)) }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: video ? 60000 : 800, candidatesTokenCount: 350 },
      modelVersion: "gemini-fake-flash",
    });
  }
  return realFetch(input, init);
}) as typeof fetch;

async function main() {
  const reset = process.argv.includes("--reset");
  if (reset) {
    await sql()`DROP TABLE IF EXISTS videos, channels, runs, llm_usage, daily_digests, on_demand_requests`;
    console.log("reset tables");
  }
  console.log("\n=== run 1 ===");
  const s1 = await runIngest("simulate");
  console.log("\n=== run 2 (dedupe: expect 0 new videos) ===");
  const s2 = await runIngest("simulate");

  const rows = await sql()`SELECT id, status, summary_source, attempts, summary->'mentions' AS m FROM videos ORDER BY id`;
  console.table(rows.map((r) => ({ ...r, m: (r.m ?? []).map((x: { name: string }) => x.name).join(", ") })));

  const problems: string[] = [];
  if (s2.new_videos !== 0) problems.push("second run inserted duplicates");
  if (rows.some((r) => (r.m ?? []).some((x: { name: string }) => /Invented|Hallucinated/.test(x.name))))
    problems.push("hallucinated mention survived");
  if (!rows.find((r) => r.id === "bbbbbbbbbb2" && r.summary_source === "metadata"))
    problems.push("private video did not fall back to metadata");
  if (rows.find((r) => r.id === "aaaaaaaaaa4")?.status !== undefined && rows.find((r) => r.id === "aaaaaaaaaa4")?.status !== "skipped")
    problems.push("short was not skipped");
  if (rows.find((r) => r.id === "aaaaaaaaaa5")) problems.push("video outside lookback was ingested");
  if (s1.channels_failed !== 1) problems.push("broken channel was not reported");
  if (rows.find((r) => r.id === "bbbbbbbbbb1")?.status !== "summarized") problems.push("busy model did not fall back to the next model");
  console.log(problems.length ? `\nFAILED:\n- ${problems.join("\n- ")}` : "\nAll simulation checks passed.");
  if (problems.length) process.exitCode = 1;
}

main().finally(closeDb);
