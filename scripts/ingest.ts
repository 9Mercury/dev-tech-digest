/**
 * Entry point for the scheduled job (GitHub Actions cron) and for manual runs:
 *   npm run ingest
 * Exits 0 even on partial failures (they are recorded in the `runs` table and shown in the UI);
 * exits 1 only if the run itself could not start, so the Actions tab flags real breakage.
 */
import { appendFileSync } from "node:fs";
import { closeDb } from "@/lib/db";
import { runIngest } from "@/lib/ingest/pipeline";

const trigger = process.env.GITHUB_EVENT_NAME ? `github:${process.env.GITHUB_EVENT_NAME}` : "manual";

runIngest(trigger)
  .then((stats) => {
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = Object.entries(stats).map(([k, v]) => `| ${k} | ${v} |`);
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Ingest run\n| stat | value |\n|---|---|\n${lines.join("\n")}\n`,
      );
    }
  })
  .catch((e) => {
    console.error("ingest could not run:", e);
    process.exitCode = 1;
  })
  .finally(closeDb);
