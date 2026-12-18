/**
 * Quick health check for your keys and model choice:
 *   npm run check
 * Lists the Gemini models your key can call and does one tiny text request with GEMINI_MODELS.
 */
import { settings } from "@/lib/config";
import { generate, listModels } from "@/lib/llm/gemini";
import { getVideoDetails, youtubeApiEnabled } from "@/lib/youtube/api";

async function main() {
  if (!settings.geminiKey) throw new Error("GEMINI_API_KEY is not set");
  const models = await listModels();
  console.log("Flash-family models available to this key:");
  console.log(models.filter((m) => /flash/.test(m)).map((m) => "  " + m).join("\n"));
  for (const model of settings.geminiModels) {
    try {
      const r = await generate({
        model,
        system: "Reply with JSON.",
        parts: [{ text: 'Return {"ok": true}' }],
        responseSchema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } }, required: ["ok"] },
      });
      console.log(`✓ ${model} works (resolved to ${r.model})`);
    } catch (e) {
      console.log(`✗ ${model}: ${(e as Error).message}`);
    }
  }
  if (youtubeApiEnabled()) {
    const d = await getVideoDetails(["dQw4w9WgXcQ"]);
    console.log(d.size ? "✓ YouTube Data API key works" : "✗ YouTube Data API returned nothing");
  } else {
    console.log("- YOUTUBE_API_KEY not set (optional)");
  }
}

main().catch((e) => {
  console.error("✗", e.message);
  process.exitCode = 1;
});
