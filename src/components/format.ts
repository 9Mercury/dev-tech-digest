export function formatDuration(s: number | null): string | null {
  if (s === null || s === undefined) return null;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function relativeTime(iso: string, now: number): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  const min = Math.round(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

/** Day key + heading in the viewer's time zone ("Today", "Yesterday", "Monday 15 Dec"). */
export function dayGroup(iso: string, now: number, timeZone?: string) {
  const fmtKey = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const key = fmtKey.format(new Date(iso));
  const today = fmtKey.format(new Date(now));
  const yesterday = fmtKey.format(new Date(now - 86400_000));
  const label =
    key === today
      ? "Today"
      : key === yesterday
        ? "Yesterday"
        : new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "short" }).format(new Date(iso));
  return { key, label };
}
