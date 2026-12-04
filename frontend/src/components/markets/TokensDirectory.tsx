"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { LayoutGroup, motion } from "framer-motion";
import { cn, isSolanaAddress } from "@/lib/utils";
import {
  type DirectoryTab,
  useTokensDirectory,
} from "@/hooks/useTokensDirectory";
import LaunchpadTokenCard from "@/components/markets/LaunchpadTokenCard";

const TABS: { id: DirectoryTab; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "new", label: "New" },
  { id: "near", label: "Near graduation" },
  { id: "graduated", label: "Graduated" },
  { id: "mcap", label: "Market cap" },
];

const PAGE_SIZE = 30;

const positionSpring = {
  type: "tween" as const,
  duration: 0.32,
  ease: [0.22, 1, 0.36, 1] as const,
};

export default function TokensDirectory({ initialQuery = "" }: { initialQuery?: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryParam = searchParams.get("q") ?? initialQuery;
  const [tab, setTab] = useState<DirectoryTab>("trending");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const { sortedTrending, filterByTab, loading } = useTokensDirectory();

  const list = useMemo(
    () => filterByTab(tab, queryParam),
    [tab, queryParam, filterByTab]
  );

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [tab, queryParam]);

  // Pasted mint in `?q=` → jump straight to the token page (even if not in the grid yet).
  useEffect(() => {
    const q = queryParam.trim();
    if (!q || !isSolanaAddress(q)) return;
    router.replace(`/token/${q}`);
  }, [queryParam, router]);

  const topTokens = useMemo(
    () => sortedTrending.slice(0, 4),
    [sortedTrending]
  );

  const visible = useMemo(
    () => list.slice(0, visibleCount),
    [list, visibleCount]
  );
  const hasMore = list.length > visibleCount;

  return (
    <div data-tales-page className="min-h-screen bg-[#0a0a0a]">
      <div className="mx-auto w-full max-w-6xl px-4 pb-4 pt-6 sm:px-6 sm:pt-10 md:px-8">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl">
            <h1 className="text-[1.75rem] font-semibold tracking-[-0.03em] text-white sm:text-[2rem]">
              Explore launches
            </h1>
            <p className="mt-2 text-[14px] leading-relaxed text-white/40">
              Bonding curves that graduate into Omnipair. Long or short any graduated token.
            </p>
          </div>
          <Link
            href="/create"
            className="inline-flex h-10 shrink-0 items-center justify-center rounded-full bg-white px-5 text-[13px] font-semibold text-[#0a0a0a] transition-opacity hover:opacity-90"
          >
            Launch a token
          </Link>
        </div>

        <section className="mt-12">
          <h2 className="mb-4 text-[12px] font-medium uppercase tracking-[0.14em] text-white/35">
            Top tokens
          </h2>
          {loading ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div
                  key={i}
                  className="animate-pulse overflow-hidden rounded-xl border border-white/[0.06]"
                >
                  <div className="aspect-[4/3] bg-white/[0.04]" />
                  <div className="space-y-2 border-t border-white/[0.05] px-3 py-2.5">
                    <div className="h-3 w-2/3 rounded-sm bg-white/[0.06]" />
                    <div className="h-3 w-1/3 rounded-sm bg-white/[0.04]" />
                  </div>
                </div>
              ))}
            </div>
          ) : topTokens.length > 0 ? (
            <LayoutGroup id="top-tokens">
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                {topTokens.map(t => (
                  <motion.div
                    key={t.mint}
                    layout
                    layoutId={`top-${t.mint}`}
                    transition={positionSpring}
                    className="min-w-0"
                  >
                    <LaunchpadTokenCard token={t} featured priority />
                  </motion.div>
                ))}
              </div>
            </LayoutGroup>
          ) : null}
        </section>

        <section id="markets" className="mt-12">
          <div className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
            {TABS.map(t => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={cn(
                  "h-10 shrink-0 rounded-full px-3.5 text-[13px] font-medium transition-colors",
                  tab === t.id
                    ? "bg-white/[0.1] text-white"
                    : "text-white/40 hover:text-white/75"
                )}
              >
                {t.label}
              </button>
            ))}
          </div>

          {loading ? (
            <div className="mt-6 grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              {Array.from({ length: 10 }).map((_, i) => (
                <div
                  key={i}
                  className="animate-pulse overflow-hidden rounded-xl border border-white/[0.06]"
                >
                  <div className="aspect-square bg-white/[0.04]" />
                  <div className="space-y-2 border-t border-white/[0.05] px-2.5 py-2.5">
                    <div className="h-3 w-2/3 rounded-sm bg-white/[0.06]" />
                    <div className="h-3 w-1/3 rounded-sm bg-white/[0.04]" />
                  </div>
                </div>
              ))}
            </div>
          ) : list.length === 0 ? (
            <div className="mt-16 text-center">
              <p className="text-sm text-white/35">No launches in this view.</p>
              <Link
                href="/create"
                className="mt-3 inline-flex text-[13px] font-medium text-white/70 underline-offset-4 hover:underline"
              >
                Launch one
              </Link>
            </div>
          ) : (
            <>
              <LayoutGroup id="token-grid">
                <div className="mt-6 grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                  {visible.map((token, i) => (
                    <motion.div
                      key={token.mint}
                      layout
                      layoutId={`grid-${token.mint}`}
                      transition={positionSpring}
                      className="min-w-0"
                    >
                      <LaunchpadTokenCard
                        token={token}
                        priority={i < 8}
                      />
                    </motion.div>
                  ))}
                </div>
              </LayoutGroup>

              {hasMore ? (
                <div className="mt-8 flex justify-center">
                  <button
                    type="button"
                    onClick={() =>
                      setVisibleCount(c => Math.min(c + PAGE_SIZE, list.length))
                    }
                    className="inline-flex h-10 items-center rounded-full border border-white/[0.12] px-5 text-[13px] font-medium text-white/70 transition-colors hover:border-white/20 hover:text-white"
                  >
                    Show more
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
