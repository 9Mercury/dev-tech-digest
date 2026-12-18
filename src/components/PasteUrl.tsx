"use client";

import { useState } from "react";
import type { DigestItem } from "@/lib/digest";
import { VideoItem } from "./VideoItem";

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "done"; item: DigestItem };

export function PasteUrl({ now }: { now: number }) {
  const [url, setUrl] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) return;
    setState({ kind: "loading" });
    try {
      const res = await fetch("/api/summarize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.item) {
        // The platform's own timeout page isn't JSON, so map the status to a readable message.
        const fallback =
          res.status === 504
            ? "This video took too long to summarize. Long videos sometimes do when Gemini is busy. Try again in a minute."
            : `Something went wrong on the server (error ${res.status}). Try again in a minute.`;
        setState({ kind: "error", message: body.error ?? fallback });
      } else {
        setState({ kind: "done", item: body.item });
      }
    } catch {
      setState({
        kind: "error",
        message: "The connection dropped before the summary arrived. Keep this tab open while it works, then try again.",
      });
    }
  }

  return (
    <section aria-labelledby="paste-h" className="mb-6">
      <h2 id="paste-h" className="sr-only">
        Summarize any YouTube video
      </h2>
      <form onSubmit={submit} className="flex gap-2">
        <label className="flex-1">
          <span className="sr-only">YouTube link</span>
          <input
            type="url"
            inputMode="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Paste any YouTube link to summarize it"
            className="w-full rounded-sm border border-rule bg-surface px-3 py-2 text-[0.9375rem] placeholder:text-muted"
          />
        </label>
        <button
          type="submit"
          disabled={state.kind === "loading"}
          className="shrink-0 rounded-sm bg-ink px-4 py-2 text-sm font-semibold text-paper disabled:opacity-60"
        >
          {state.kind === "loading" ? "Summarizing…" : "Summarize"}
        </button>
      </form>
      <div aria-live="polite">
        {state.kind === "loading" && (
          <p className="mt-2 text-sm text-muted">Gemini is watching the video. This usually takes 15–90 seconds; keep this tab open.</p>
        )}
        {state.kind === "error" && <p className="mt-2 text-sm text-ink">{state.message}</p>}
        {state.kind === "done" && (
          <div className="mt-3 overflow-hidden rounded-sm border border-rule">
            <VideoItem item={state.item} now={now} />
          </div>
        )}
      </div>
    </section>
  );
}
