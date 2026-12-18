# Dev Tech Digest

**Live app:** https://dev-tech-digest.vercel.app · **Repo:** https://github.com/9Mercury/dev-tech-digest

## Overview

Dev Tech Digest tracks a list of developer-focused YouTube channels (AI models, AI coding tools, MCP, agent frameworks, dev tooling). Every 3 hours it picks up their new uploads and has Gemini watch each video, then shows the results on one page, newest first. Each entry has a one-sentence TL;DR, 3–5 key points, the tools and models it mentions, a topic tag, the format (news, tutorial, review…) and a "watch if you…" line. The goal is that a developer can scan the page and decide in seconds what's worth watching.

Extras beyond the core: paste any YouTube URL to summarize it on demand, search and filter by topic, channel or tool name, a "last 24 hours" summary across all new videos, and Postgres storage so no video is ever summarized twice.

## Architecture

```mermaid
flowchart LR
  subgraph GH["GitHub Actions (cron, every 3h)"]
    A[scripts/ingest.ts]
  end
  CFG[config/channels.json] --> A
  RSS[YouTube RSS feeds<br/>0 quota] --> A
  YT[YouTube Data API<br/>optional, ~1 unit/run] --> A
  A -- "YouTube URL + prompt" --> G[Gemini API<br/>free tier]
  G -- "JSON summary" --> A
  A --> DB[(Neon Postgres)]
  DB --> W[Next.js on Vercel<br/>digest page]
  U[Browser] --> W
  U -- "paste a URL" --> API[/api/summarize/] --> G
  API --> DB
```

The flow for one scheduled run (`src/lib/ingest/pipeline.ts`):

1. **Channels.** Read `config/channels.json` and resolve any `@handle` without an id to a channel id (cached in the DB).
2. **Discover.** Fetch each channel's RSS feed (latest ~15 uploads). If a feed is down, fall back to the Data API uploads playlist. Shorts and anything older than `LOOKBACK_DAYS` are dropped.
3. **Dedupe.** The video id is the primary key. Known ids are skipped, so each video is processed once.
4. **Enrich (optional).** One `videos.list` call per 50 new videos adds the duration, full description and live status.
5. **Summarize.** Up to `MAX_SUMMARIES_PER_RUN` pending videos are summarized, newest first, with a pause between calls.
6. **Daily digest.** One cheap text-only call turns the last 24 hours of TL;DRs into the "Last 24 hours" box.
7. **Run log.** Every stage records its errors in the `runs` table, and the page's status line reads from it.

Code layout:

```
config/channels.json      tracked channels (data, not code)
scripts/                  ingest (cron entry), migrate, check (key/model health), simulate (offline test)
src/lib/youtube/          rss.ts (discovery), api.ts (Data API, URL parsing)
src/lib/llm/              gemini.ts (REST client + error classes), prompt.ts, summarize.ts (strategy + guards)
src/lib/ingest/           pipeline.ts (orchestration, budgets, failure policy)
src/lib/db.ts             schema + all SQL
src/lib/digest.ts         page data loader (never throws)
src/app/, src/components/ UI and /api/summarize
.github/workflows/        ingest.yml (cron), ci.yml (typecheck, lint, simulate, build)
```

## Tech choices

| Part | Choice | Why |
| --- | --- | --- |
| Frontend + API | Next.js (App Router, TypeScript) | One codebase for the page and the paste-a-URL endpoint. A server component reads the DB directly, and the static shell plus skeleton loads instantly while data streams in. |
| Hosting | Vercel (Hobby) | Free, deploys on every push, and secrets live in env vars. |
| Storage | Neon Postgres (free) | Dedupe is a primary key, summaries are `jsonb`, and the run log and quota budget are just tables. Serverless-friendly pooled connections. |
| Scheduling | GitHub Actions cron | Free for public repos, with no serverless time limit (a video summary can take 30–60s, and a run does up to 12). The Vercel Hobby cron runs at most once a day. Manual "Run workflow" button, logs and step summary come free. |
| LLM | Gemini Flash (free tier) via REST | It accepts a **YouTube URL as video input**, so it listens to the audio and sees the screen. That removes the captions problem entirely. JSON-schema output mode. |
| Discovery | YouTube RSS + optional Data API | RSS costs zero quota. The API adds durations for ~1 unit per run. We never use `search.list` (100 units per call). |

## How fetching works

- **When:** GitHub Actions at minute 17 of every third hour (`17 */3 * * *`), plus a manual "Run workflow" button. `concurrency: ingest` prevents overlapping runs.
- **What it reads:** each channel's public RSS feed (`youtube.com/feeds/videos.xml?channel_id=…`).
- **Avoiding duplicate work:**
  - `videos.id` is the primary key and inserts use `ON CONFLICT DO NOTHING`.
  - Only `pending` videos are sent to the LLM, and a summarized video is never sent again (on-demand requests check the DB first too).
  - Live or upcoming streams aren't stored until they become normal videos, so they're never summarized half-finished.
- **Changing channels:** edit `config/channels.json` (the GitHub web editor is fine). The next run picks it up with no code change. You can also set the `CHANNELS_JSON` repository variable. Removed channels are marked inactive and hidden from the page.

## Summarization

**Model:** `gemini-flash-latest`, falling back to `gemini-flash-lite-latest`. This is configurable with `GEMINI_MODELS`, and `npm run check` lists what your key can call. The fallback triggers when a model is retired (404) or its quota is used up.

**Getting the video content:** the video's YouTube URL is passed as a `fileData` part, so Gemini processes the actual audio and frames. This works for videos with no captions and costs nothing extra to fetch. To control tokens:
- 0.2 frames per second (dev videos are mostly talk and screens; the audio carries the content) and low media resolution
- Videos longer than `MAX_VIDEO_MINUTES` (45) are clipped with `videoMetadata` offsets and labelled as partial
- A **daily video-seconds budget** (`DAILY_VIDEO_SECONDS_BUDGET`, tracked in `llm_usage` and reset at midnight Pacific like Gemini's quota). Once it's spent, videos are summarized from title + description instead.

**Prompt** (full text in `src/lib/llm/prompt.ts`): the system prompt casts the model as writing for a busy developer who has seconds per video, and it sets these rules:
- Use only what's in the material.
- TL;DR is one sentence, max 30 words, leading with the concrete news; never "In this video".
- Key points are specific: versions, numbers, commands, the presenter's verdict.
- Mentions must be explicitly named, spelled officially, and carry evidence (a `mm:ss` timestamp or a quote). *"If you are not sure a name was actually said, leave it out. A missing mention is fine; an invented one is not."*
- Topic definitions are spelled out, so "Cursor" lands in AI coding tools and "LangGraph" in frameworks.

**Output control:** `responseSchema` constrains decoding to the JSON shape, and `zod` validates it again before anything is stored.

**Hallucination guard in code** (`cleanSummary`): mentions without evidence, duplicates and the channel's own name are dropped. For description-only summaries, a mention survives only if the name literally appears in the title or description.

## Limits and failures

| Limit / failure | What the app does |
| --- | --- |
| **Gemini rate limit (per minute)** | 7s pause between calls and at most 12 summaries per run. On a 429 with a short `retryDelay`, wait and retry once. |
| **Gemini daily quota exhausted** | The run stops calling the LLM and the remaining videos stay `pending` (no attempt counted). The page shows "N summaries queued", and they're picked up next run or after the midnight-Pacific reset. |
| **Model retired / not available for the key** | Falls through to the next model in `GEMINI_MODELS`. |
| **Gemini overloaded (HTTP 503 "high demand")** | Falls through to the next model. If every model is busy, the video stays pending **without using an attempt**, and after 3 busy videos in a row the run stops calling the LLM. |
| **Video can't be processed** (private, region-locked, too long, processing error) | Retried once without custom fps, then summarized from title + description. The item is labelled "From description only". |
| **Videos without captions** | Not a problem: Gemini listens to the audio itself. |
| **Bad LLM output** (invalid JSON, fails validation) | Logged on the video and retried next run. The last attempt uses the description. After `MAX_ATTEMPTS` the card says it couldn't be summarized and still links to the video. |
| **YouTube Data API quota / bad key** | The API is optional, so the run continues from RSS data (no durations). The error is recorded in the run log. |
| **RSS feed down for a channel** | Falls back to the uploads playlist via the API. If that fails too, the channel's error is shown under "issues in the last run" and other channels are unaffected. |
| **Database down** | The page shows "The digest can't load right now" instead of a blank page or crash. The cron job fails visibly in the Actions tab. |
| **Scheduler stopped / runs failing** | The page warns when the last successful fetch is older than ~7 hours. |
| **First deploy, empty DB** | An empty state explains the first fetch hasn't run yet and points to the paste box. |
| **Abuse of the paste box** | 5 requests per IP per hour and 40 per day (IP stored only as a salted hash), and cached results don't count. |
| **Job killed mid-run** | Runs stuck in `running` for over an hour are closed as failed on the next run. |

These paths are tested offline by `npm run simulate`, which fakes YouTube and Gemini: a 500 feed, a 400 private video, invalid JSON and a daily-quota 429. It asserts dedupe, fallbacks and the hallucination filter. CI runs it on every push.

### What actually happened in production

These came up during the first real runs, and each one changed the code:

1. **Gemini free tier returned 503 "model is currently experiencing high demand"** for most of the second run. The first version treated that like a broken video: no fallback model, and it used up the video's attempts, which would have pushed videos into description-only summaries. Now 5xx is a separate "busy" error that falls through to `flash-lite` and never counts against the video. Attempts already lost to it are given back. In the next run, 10 of 12 videos were summarized from the video itself and 2 waited.
2. **Unset GitHub Actions variables arrive as empty strings, not undefined.** `GEMINI_MODELS ?? default` gave an empty model list, so every summary failed with the message "undefined". The fix is `||` with an explicit default, and `errorMessage()` now never returns "undefined".
3. **Neon's connection string ends with `channel_binding=require`.** postgres.js forwards unknown URL parameters to the server, so the code strips it (`sslmode=require` keeps TLS).
4. **CI failed on a fresh checkout** because `LayoutProps` comes from types that Next generates. `typecheck` now runs `next typegen` first.

Throughput note: with up to 12 videos per run at 30–90s of video processing each, a run takes 10–16 minutes. That's well inside the 30-minute job limit, and a backlog of ~30 videos clears in 2–3 scheduled runs.

## Local setup

Requires Node 22+ and a Postgres database (local, Docker, or a free Neon project).

```bash
git clone <repo> && cd dev-tech-digest
npm install
cp .env.example .env        # fill in DATABASE_URL and GEMINI_API_KEY (YOUTUBE_API_KEY optional)
npm run check               # verifies the keys and which Gemini models work
npm run ingest              # creates tables, fetches and summarizes (takes a few minutes)
npm run dev                 # http://localhost:3000
```

Offline, with no API keys: `npm run simulate -- --reset` (against a local Postgres), then `npm run dev`.

**Deploy:**
1. Create a Neon database.
2. Import the repo in Vercel and set `DATABASE_URL`, `GEMINI_API_KEY` and `YOUTUBE_API_KEY`.
3. Add the same three as GitHub repository secrets.
4. Run the "Ingest videos" workflow once by hand.

## AI tools used

**Claude (Anthropic)** was the only AI tool I used. I worked with it as a pair programmer, and here is how:

- **Planning.** I gave Claude the brief and asked it to break down everything we needed to build. It asked me questions about the setup first (which stack and hosting, which accounts I had), and we chose Next.js on Vercel with Postgres and a GitHub Actions scheduler.
- **Choosing services.** Claude suggested the APIs we'd need. I asked whether each one was free or paid and how they worked (for example, whether my existing Gemini key could also be used for YouTube, and why separate keys are better). Then I created the accounts and keys myself:
  - **Neon** (neon.tech): free Postgres database
  - **Google AI Studio**: Gemini API key (free tier) for the summaries
  - **Google Cloud Console**: YouTube Data API v3 key, used for video details like duration and full description. New videos themselves are discovered through each channel's free RSS feed.
- **Code.** Claude wrote the first draft of the code and delivered it as git bundles, which I pushed to this repo from my machine. I set up the secrets in GitHub Actions and the environment variables in Vercel, deployed the app, and ran the scheduled job.
- **Debugging in production.** The first real runs failed, and we went back and forth fixing it. I ran the jobs and sent Claude the logs and screenshots; Claude found the causes and changed the code. The biggest issue was Gemini's free tier returning "high demand" (503) errors. The fix: if one model is busy the app falls back to a second model, and a busy Google never counts as a failure of the video itself (details in "What actually happened in production").
- **README.** Claude drafted the README from the code we built. I reviewed and edited it and wrote this section myself.

**Tech stack in one line:** YouTube RSS + YouTube Data API v3 → GitHub Actions (every 3h) → Gemini (watches each video, returns a structured summary) → Neon Postgres → Next.js page on Vercel.

## Assumptions

- "New videos" means uploads from the last 7 days at first launch, then everything published after that. Shorts and live streams are excluded (Shorts are rarely worth a summary, and streams aren't finished).
- A config file in the repo counts as "no code change" for managing channels, as the brief allows. Editing it on GitHub needs no redeploy because the cron job reads it at run time.
- Gemini free-tier limits change often, so every limit is an env var rather than a hard-coded assumption.

## Next steps

- Per-video transcript fallback (when available) for a second opinion on mentions, and a small canonical list of tool names to normalise spellings
- An admin page to add or remove channels and re-run a single video
- Email or RSS output of the daily digest
- Evaluate summaries against a small hand-labelled set to tune the prompt with numbers, not impressions
- Pagination past the latest 200 videos
