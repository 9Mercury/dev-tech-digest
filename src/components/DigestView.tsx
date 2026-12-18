"use client";

import { useDeferredValue, useMemo, useState, useSyncExternalStore } from "react";
import type { DigestData, DigestItem } from "@/lib/digest";
import { TOPICS, TOPIC_LABELS, type Topic } from "@/lib/types";
import { dayGroup, relativeTime } from "./format";
import { PasteUrl } from "./PasteUrl";
import { VideoItem } from "./VideoItem";

type Ok = Extract<DigestData, { ok: true }>;

/** How often the GitHub Actions cron runs (keep in sync with .github/workflows/ingest.yml). */
const RUN_EVERY_HOURS = 3;

export function DigestView({ data }: { data: Ok }) {
  // Server render (and hydration) use the server clock and UTC; afterwards the viewer's clock and zone.
  const now = useSyncExternalStore(subscribeMinute, currentMinute, () => new Date(data.generatedAt).getTime());
  const tz = useSyncExternalStore(noopSubscribe, localZone, () => "UTC");

  const [topic, setTopic] = useState<Topic | "all">("all");
  const [channel, setChannel] = useState("all");
  const [query, setQuery] = useState("");
  const q = useDeferredValue(query.trim().toLowerCase());

  const counts = useMemo(() => {
    const c = Object.fromEntries(TOPICS.map((t) => [t, 0])) as Record<Topic, number>;
    for (const i of data.items) if (i.summary) c[i.summary.topic]++;
    return c;
  }, [data.items]);

  const filtered = useMemo(
    () =>
      data.items.filter((i) => {
        if (topic !== "all" && i.summary?.topic !== topic) return false;
        if (channel !== "all" && i.channelId !== channel) return false;
        if (q && !haystack(i).includes(q)) return false;
        return true;
      }),
    [data.items, topic, channel, q],
  );

  const groups = useMemo(() => {
    const out: { key: string; label: string; items: DigestItem[] }[] = [];
    for (const i of filtered) {
      const g = dayGroup(i.publishedAt, now, tz);
      const last = out[out.length - 1];
      if (last?.key === g.key) last.items.push(i);
      else out.push({ ...g, items: [i] });
    }
    return out;
  }, [filtered, now, tz]);

  const filtering = topic !== "all" || channel !== "all" || q !== "";
  const clear = () => {
    setTopic("all");
    setChannel("all");
    setQuery("");
  };

  return (
    <>
      <StatusBar data={data} now={now} />

      {data.daily && <TodayBox daily={data.daily} now={now} />}

      <PasteUrl now={now} />

      <div className="sticky top-0 z-10 -mx-4 border-b border-rule bg-paper/95 px-4 py-3 backdrop-blur sm:mx-0 sm:px-0">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="relative flex-1">
            <span className="sr-only">Search videos</span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search titles, summaries or tools (e.g. Claude Code, MCP)"
              className="w-full rounded-sm border border-rule bg-surface px-3 py-2 text-[0.9375rem] placeholder:text-muted"
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-muted">
            Channel
            <select
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              className="rounded-sm border border-rule bg-surface px-2 py-2 text-[0.9375rem] text-ink"
            >
              <option value="all">All channels</option>
              {data.channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="mt-3 -mb-1 flex gap-1.5 overflow-x-auto pb-1" role="group" aria-label="Filter by topic">
          <TopicButton active={topic === "all"} onClick={() => setTopic("all")} label="All topics" />
          {TOPICS.filter((t) => counts[t] > 0).map((t) => (
            <TopicButton
              key={t}
              active={topic === t}
              onClick={() => setTopic(topic === t ? "all" : t)}
              label={`${TOPIC_LABELS[t]} ${counts[t]}`}
              color={`var(--t-${t})`}
            />
          ))}
        </div>
      </div>

      <div aria-live="polite" className="sr-only">
        {filtering ? `${filtered.length} videos match` : ""}
      </div>

      {data.items.length === 0 ? (
        <EmptyFirstRun />
      ) : filtered.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-lg">No videos match these filters.</p>
          <button type="button" onClick={clear} className="mt-3 text-sm font-medium underline underline-offset-4">
            Clear filters
          </button>
        </div>
      ) : (
        groups.map((g) => (
          <section key={g.key} aria-labelledby={`day-${g.key}`} className="mt-8">
            <h2 id={`day-${g.key}`} className="mb-3 flex items-baseline gap-3 font-serif text-2xl">
              {g.label}
              <span className="font-sans text-sm text-muted">
                {g.items.length} {g.items.length === 1 ? "video" : "videos"}
              </span>
            </h2>
            <div className="space-y-px overflow-hidden rounded-sm border border-rule bg-rule">
              {g.items.map((i) => (
                <VideoItem key={i.id} item={i} now={now} />
              ))}
            </div>
          </section>
        ))
      )}

      <footer className="mt-12 border-t border-rule pt-4 pb-10 text-sm text-muted">
        Summaries are generated by Gemini from the videos themselves and can be wrong. Checks for new videos every{" "}
        {RUN_EVERY_HOURS} hours.
      </footer>
    </>
  );
}

function subscribeMinute(cb: () => void) {
  const t = setInterval(cb, 60_000);
  return () => clearInterval(t);
}
const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;
const noopSubscribe = () => () => {};
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function haystack(i: DigestItem) {
  const s = i.summary;
  return [i.title, i.channel, s?.tldr, ...(s?.key_points ?? []), ...(s?.mentions.map((m) => m.name) ?? [])]
    .join(" ")
    .toLowerCase();
}

function TopicButton({ active, onClick, label, color }: { active: boolean; onClick: () => void; label: string; color?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`shrink-0 rounded-sm border px-2.5 py-1 text-sm font-medium whitespace-nowrap ${
        active ? "border-ink bg-ink text-paper" : "border-rule bg-surface text-ink hover:border-muted"
      }`}
    >
      {color && (
        <span aria-hidden className="mr-1.5 inline-block size-2 rounded-full align-middle" style={{ background: color }} />
      )}
      {label}
    </button>
  );
}

function StatusBar({ data, now }: { data: Ok; now: number }) {
  const { lastRun, lastSuccessAt, pending, channelErrors } = data.status;
  const stale = lastSuccessAt && now - new Date(lastSuccessAt).getTime() > (RUN_EVERY_HOURS * 2 + 1) * 3600_000;
  const problems = [
    ...(lastRun?.errors ?? []).filter((e) => !channelErrors.some((c) => e.includes(c.name))),
    ...channelErrors.map((c) => `${c.name}: ${c.error}`),
  ];
  return (
    <div className="mb-6 text-sm text-muted">
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          {lastSuccessAt ? (
            <>
              Updated <strong className="font-medium text-ink">{relativeTime(lastSuccessAt, now)}</strong>
            </>
          ) : (
            "Waiting for the first fetch"
          )}
        </span>
        {pending > 0 && (
          <span>
            {pending} {pending === 1 ? "summary" : "summaries"} queued
          </span>
        )}
        {lastRun?.status === "running" && now - new Date(lastRun.startedAt).getTime() < 30 * 60_000 && (
          <span>Fetching new videos now</span>
        )}
      </p>
      {stale && (
        <p className="mt-2 text-ink" role="status">
          The last successful fetch was {relativeTime(lastSuccessAt!, now)}. New videos may be missing until the next run succeeds.
        </p>
      )}
      {problems.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-ink">
            {problems.length === 1 ? "1 issue" : `${problems.length} issues`} in the last run
          </summary>
          <ul className="mt-1.5 list-disc space-y-1 pl-5">
            {problems.slice(0, 8).map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function TodayBox({ daily, now }: { daily: NonNullable<Ok["daily"]>; now: number }) {
  return (
    <section aria-labelledby="today-h" className="mb-8 border-y-2 border-ink py-5">
      <h2 id="today-h" className="text-sm text-muted">
        Last 24 hours, as of {relativeTime(daily.createdAt, now)}
      </h2>
      <p className="mt-1 max-w-[30ch] font-serif text-3xl leading-tight sm:max-w-none sm:text-[2.125rem]">
        {daily.content.headline}
      </p>
      <ul className="mt-3 max-w-[72ch] list-disc space-y-1.5 pl-5 text-[0.9375rem] leading-relaxed">
        {daily.content.bullets.map((b, i) => (
          <li key={i}>{b}</li>
        ))}
      </ul>
    </section>
  );
}

function EmptyFirstRun() {
  return (
    <div className="py-16 text-center">
      <p className="font-serif text-2xl">No videos yet</p>
      <p className="mx-auto mt-2 max-w-[48ch] text-muted">
        The first fetch hasn&apos;t finished. It runs automatically every {RUN_EVERY_HOURS} hours, and summaries show up here
        as soon as it does. You can summarize any video right now with the box above.
      </p>
    </div>
  );
}
