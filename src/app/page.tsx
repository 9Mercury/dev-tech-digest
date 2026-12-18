import { Suspense } from "react";
import { DigestView } from "@/components/DigestView";
import { loadDigest } from "@/lib/digest";

export default function Page() {
  return (
    <main className="mx-auto max-w-[60rem] px-4 pt-8 sm:px-6 sm:pt-12">
      <header className="mb-5">
        <h1 className="font-serif text-[2.5rem] leading-none font-medium tracking-tight sm:text-[3.25rem]">Dev Tech Digest</h1>
        <p className="mt-3 max-w-[56ch] text-[1.0625rem] text-muted">
          New videos on AI models, coding tools, MCP and dev tooling, summarized so you can decide in seconds what&apos;s
          worth watching.
        </p>
      </header>
      <Suspense fallback={<DigestSkeleton />}>
        <Digest />
      </Suspense>
    </main>
  );
}

/** Uncached: reads the database on every request (cheap; one indexed query). */
async function Digest() {
  const data = await loadDigest();
  if (!data.ok) {
    return (
      <div role="alert" className="border-y-2 border-ink py-6">
        <p className="font-serif text-2xl">The digest can&apos;t load right now</p>
        <p className="mt-2 max-w-[60ch] text-muted">
          {data.reason === "not-configured"
            ? "This deployment has no database configured yet. Set DATABASE_URL and redeploy."
            : `${data.message} Summaries are safe; reload the page in a minute.`}
        </p>
      </div>
    );
  }
  return <DigestView data={data} />;
}

function DigestSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the digest">
      <div className="mb-6 h-4 w-48 animate-pulse rounded-sm bg-rule" />
      <div className="space-y-px overflow-hidden rounded-sm border border-rule bg-rule">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="grid grid-cols-[1fr_7rem] gap-4 bg-surface p-4 sm:grid-cols-[11rem_1fr]">
            <div className="aspect-video animate-pulse rounded-sm bg-rule max-sm:order-2" />
            <div className="space-y-2.5">
              <div className="h-3 w-1/3 animate-pulse rounded-sm bg-rule" />
              <div className="h-5 w-11/12 animate-pulse rounded-sm bg-rule" />
              <div className="h-5 w-2/3 animate-pulse rounded-sm bg-rule" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
