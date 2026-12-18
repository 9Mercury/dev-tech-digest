/** Error carrying the HTTP status so callers can tell quota (403/429) from transient (5xx) failures. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public body = "",
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch with a timeout and a small retry for network errors and 5xx.
 * 4xx (including 429) is NOT retried here — quota handling is a policy decision for the caller.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit & { timeoutMs?: number; retries?: number } = {},
): Promise<Response> {
  const { timeoutMs = 15000, retries = 2, ...rest } = init;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 500 && attempt < retries) {
        lastErr = new HttpError(res.status, `HTTP ${res.status} from ${new URL(url).host}`);
      } else {
        return res;
      }
    } catch (e) {
      lastErr = e;
    }
    await sleep(1000 * 2 ** attempt);
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return e === undefined ? "unknown error" : String(e);
}
