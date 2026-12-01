"use client";

import { useEffect, useMemo, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Token, Trade } from "@/types";
import { cn, formatNumber } from "@/lib/utils";
import TokenGraduatedActivity from "@/components/token/TokenGraduatedActivity";
import TokenHoldersList from "@/components/token/TokenHoldersList";
import { useMintHolders } from "@/hooks/useMintHolders";
import {
  listOpenPositions,
  type OpenLeveragePosition,
} from "@/lib/openPositions";
import type { OmnipairPoolSnapshot } from "@/lib/omnipairPoolState";

export type GraduatedFeedSection = "activity" | "holders" | "positions";

type Props = {
  token: Token;
  trades: Trade[];
  solUsd: number | null;
  holderCount: number | null;
  holderLoading: boolean;
  tradesLoading?: boolean;
  omnipairPoolSnapshot?: OmnipairPoolSnapshot | null;
  poolReady?: boolean;
  initialSection?: GraduatedFeedSection;
  /** Bonding markets have no Omnipair positions — hide that tab. */
  hidePositions?: boolean;
};

export default function TokenGraduatedFeed({
  token,
  trades,
  solUsd,
  holderCount,
  holderLoading,
  tradesLoading = false,
  omnipairPoolSnapshot = null,
  poolReady = false,
  initialSection = "activity",
  hidePositions = false,
}: Props) {
  const { publicKey } = useWallet();
  const [section, setSection] = useState<GraduatedFeedSection>(() => {
    if (hidePositions && initialSection === "positions") return "activity";
    if (initialSection === "holders" || initialSection === "positions") {
      return initialSection;
    }
    return "activity";
  });
  const [myPositions, setMyPositions] = useState<OpenLeveragePosition[]>([]);
  const walletKey = publicKey?.toBase58() ?? null;

  useEffect(() => {
    if (!walletKey) {
      setMyPositions([]);
      return;
    }
    const syncLocal = () => {
      setMyPositions(
        listOpenPositions(token.mint).filter(
          p => p.wallet.toLowerCase() === walletKey.toLowerCase()
        )
      );
    };
    syncLocal();
    const onChange = () => syncLocal();
    window.addEventListener("higher:positions-changed", onChange);
    window.addEventListener("tales:positions-updated", onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener("higher:positions-changed", onChange);
      window.removeEventListener("tales:positions-updated", onChange);
      window.removeEventListener("storage", onChange);
    };
  }, [walletKey, token.mint]);

  const requestClose = useMemo(
    () => (position: OpenLeveragePosition) => {
      window.dispatchEvent(
        new CustomEvent("higher:request-close-position", {
          detail: { mint: token.mint, positionId: position.id, position },
        })
      );
    },
    [token.mint]
  );

  // Always fetch the list so count matches the Holders table (excludes pool vault).
  const { holders, loading: holdersListLoading, count: listCount } = useMintHolders(
    token.mint,
    true,
    token.gammPool ? [token.gammPool] : []
  );

  // Prefer uncapped counts (list totalCount or header hook) — never the
  // truncated table length, which used to show "40" while the strip showed more.
  const displayCount =
    listCount > 0
      ? listCount
      : holderCount != null && holderCount > 0
        ? holderCount
        : holdersListLoading
          ? holderCount
          : 0;

  const spotSol =
    omnipairPoolSnapshot?.spotPriceSol && omnipairPoolSnapshot.spotPriceSol > 0
      ? omnipairPoolSnapshot.spotPriceSol
      : token.currentPrice;

  return (
    <section className="token-feed">
      <div className="token-feed-tabs" role="tablist" aria-label="Token feed">
        <button
          type="button"
          role="tab"
          aria-selected={section === "activity"}
          onClick={() => setSection("activity")}
          className={cn(
            "token-feed-tab",
            section === "activity" && "token-feed-tab-active"
          )}
        >
          Activity
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "holders"}
          onClick={() => setSection("holders")}
          className={cn(
            "token-feed-tab",
            section === "holders" && "token-feed-tab-active"
          )}
        >
          Holders
          <span className="ml-2 text-sm font-normal text-white/40">
            {holdersListLoading && holderLoading
              ? "…"
              : `${formatNumber(displayCount ?? 0)}`}
          </span>
        </button>
      </div>

      <div className="token-feed-panel">
        {section === "activity" ? (
          <TokenGraduatedActivity
            ticker={token.ticker}
            trades={trades}
            solUsd={solUsd}
            spotSol={spotSol}
            loading={tradesLoading}
            connectedWallet={walletKey}
            openPositions={myPositions}
            onClosePosition={
              poolReady && omnipairPoolSnapshot ? requestClose : undefined
            }
          />
        ) : (
          <TokenHoldersList
            holders={holders}
            loading={holdersListLoading}
            ticker={token.ticker}
            totalSupply={token.totalSupply}
          />
        )}
      </div>
    </section>
  );
}
