"use client";

import { useState } from "react";
import type { DigestItem } from "@/lib/digest";
import { TOPIC_LABELS, type Topic } from "@/lib/types";
import { formatDuration, relativeTime } from "./format";

const SOURCE_NOTE: Record<string, string> = {
  metadata: "Summary based on the title and description only. The video itself couldn't be processed.",
  "video-partial": "Long video: summary covers the first part plus the description.",
};

export function VideoItem({ item, now }: { item: DigestItem; now: number }) {
  const [open, setOpen] = useState(false);
  const s = item.summary;
  const topic: Topic = s?.topic ?? "other";
  const url = `https://www.youtube.com/watch?v=${item.id}`;
  const duration = formatDuration(item.durationSeconds);
  const panelId = `kp-${item.id}`;

  return (
    <article
      className="grid grid-cols-[1fr_7rem] gap-x-4 gap-y-2 border-l-[3px] bg-surface py-4 pr-4 pl-4 sm:grid-cols-[11rem_1fr] sm:gap-x-5 sm:pl-5"
      style={{ borderLeftColor: s ? `var(--t-${topic})` : "var(--rule)" }}
    >
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="relative col-start-2 row-start-1 aspect-video self-start overflow-hidden rounded-sm bg-rule sm:col-start-1 sm:row-span-2"
        aria-label={`Watch "${item.title}" on YouTube`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- YouTube already serves sized thumbnails */}
        <img src={item.thumbnail} alt="" loading="lazy" className="size-full object-cover" />
        {duration && (
          <span className="absolute right-1 bottom-1 rounded-sm bg-black/80 px-1 text-xs font-medium text-white tabular-nums">
            {duration}
          </span>
        )}
      </a>

      <div className="col-start-1 row-start-1 min-w-0 sm:col-start-2">
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[0.8125rem] text-muted">
          {s && (
            <span className="font-semibold" style={{ color: `var(--t-${topic})` }}>
              {TOPIC_LABELS[topic]}
            </span>
          )}
          <span className="font-medium text-ink">{item.channel}</span>
          <time dateTime={item.publishedAt} title={new Date(item.publishedAt).toUTCString()}>
            {relativeTime(item.publishedAt, now)}
          </time>
          {s?.format && <span className="capitalize">{s.format.replace("-", " ")}</span>}
        </p>

      </div>

      <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2">
        {s ? (
          <p className="mb-1.5 font-serif text-[1.1875rem] leading-snug text-ink sm:text-[1.3125rem]">{s.tldr}</p>
        ) : (
          <StatusLine item={item} />
        )}
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="text-[0.9375rem] leading-snug text-muted underline decoration-rule underline-offset-4 hover:text-ink hover:decoration-current"
        >
          {item.title}
        </a>

        {s && s.mentions.length > 0 && (
          <ul className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Mentioned tools and models">
            {s.mentions.map((m) => (
              <li
                key={m.name}
                className="rounded-sm border border-rule px-1.5 py-px text-[0.8125rem] text-ink"
                title={m.evidence ? `${m.kind} · ${m.evidence}` : m.kind}
              >
                {m.name}
              </li>
            ))}
          </ul>
        )}

        {s && (
          <>
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              aria-controls={panelId}
              className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-ink"
            >
              <svg
                aria-hidden
                width="10"
                height="10"
                viewBox="0 0 10 10"
                className={`transition-transform ${open ? "rotate-90" : ""}`}
              >
                <path d="M3 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" />
              </svg>
              {open ? "Hide key points" : `${s.key_points.length} key points`}
            </button>
            {open && (
              <div id={panelId} className="mt-2 max-w-[68ch]">
                <ul className="list-disc space-y-1.5 pl-5 text-[0.9375rem] leading-relaxed marker:text-muted">
                  {s.key_points.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
                {s.watch_if && <p className="mt-3 text-[0.9375rem] text-muted">{s.watch_if}</p>}
                {item.source && SOURCE_NOTE[item.source] && (
                  <p className="mt-2 text-[0.8125rem] text-muted">{SOURCE_NOTE[item.source]}</p>
                )}
              </div>
            )}
            {!open && item.source === "metadata" && (
              <span className="ml-3 text-[0.8125rem] text-muted">From description only</span>
            )}
          </>
        )}
      </div>
    </article>
  );
}

function StatusLine({ item }: { item: DigestItem }) {
  if (item.status === "failed") {
    return (
      <p className="mb-1.5 text-[0.9375rem] text-muted">
        Couldn&apos;t summarize this video{item.lastError ? ` (${shorten(item.lastError)})` : ""}. The link still works.
      </p>
    );
  }
  return (
    <p className="mb-1.5 text-[0.9375rem] text-muted">
      Summary queued.{" "}
      {item.lastError ? `Last try failed (${shorten(item.lastError)}); it will retry on the next run.` : "It will appear after the next run."}
    </p>
  );
}

function shorten(s: string) {
  return s.length > 90 ? s.slice(0, 87) + "…" : s;
}
