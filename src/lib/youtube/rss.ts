import { XMLParser } from "fast-xml-parser";
import { HttpError, fetchWithRetry } from "../http";

export interface FeedVideo {
  id: string;
  channelId: string;
  channelTitle: string;
  title: string;
  description: string;
  publishedAt: Date;
  thumbnailUrl: string;
  /** The feed links Shorts as /shorts/<id>, which lets us drop them without spending API quota. */
  isShort: boolean;
}

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });

/**
 * Primary discovery path: every channel has a public Atom feed of its latest ~15 uploads.
 * It costs zero YouTube API quota, which is why we use it instead of search.list (100 units/call).
 */
export async function fetchChannelFeed(channelId: string): Promise<FeedVideo[]> {
  const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
  const res = await fetchWithRetry(url, { timeoutMs: 15000 });
  if (!res.ok) throw new HttpError(res.status, `RSS feed returned HTTP ${res.status}`);
  return parseFeed(await res.text());
}

export function parseFeed(xml: string): FeedVideo[] {
  const doc = parser.parse(xml);
  const feed = doc?.feed;
  if (!feed) throw new Error("RSS response was not an Atom feed");
  const entries = feed.entry ? (Array.isArray(feed.entry) ? feed.entry : [feed.entry]) : [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped external payload
  return entries.map((e: Record<string, any>) => {
    const group = e["media:group"] ?? {};
    const link = Array.isArray(e.link) ? e.link[0] : e.link;
    const href: string = link?.["@_href"] ?? "";
    const id = String(e["yt:videoId"]);
    return {
      id,
      channelId: String(e["yt:channelId"] ?? ""),
      channelTitle: String(e.author?.name ?? feed.title ?? ""),
      title: String(e.title ?? group["media:title"] ?? "").trim(),
      description: String(group["media:description"] ?? "").trim(),
      publishedAt: new Date(e.published),
      thumbnailUrl: group["media:thumbnail"]?.["@_url"] ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      isShort: href.includes("/shorts/"),
    } satisfies FeedVideo;
  });
}
