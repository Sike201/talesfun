"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  CURVE_FEE_PCT,
  FIXED_SUPPLY,
  GRADUATION_SOL,
  OMNIPAIR_SWAP_FEE_BPS,
  PROGRAM_ID,
  TOTAL_FEE_BPS,
} from "@/types";
import { LAUNCH_FEE_SOL, PLATFORM_FEE_PCT_LABEL } from "@/lib/platformFee";
import { cn } from "@/lib/utils";

const NETWORK = (process.env.NEXT_PUBLIC_NETWORK || "devnet").toLowerCase();
const IS_DEVNET = NETWORK !== "mainnet" && NETWORK !== "mainnet-beta";
const CURVE_SOLD = 793_100_000;
const CURVE_SEEDED = 206_900_000;
const VIRTUAL_SOL = GRADUATION_SOL === 0.5 ? 0.176470588 : 30;
const POOL_OPEN_FEE_SOL = 0.2;
const DUSK_SWAP_FEE_PCT = (OMNIPAIR_SWAP_FEE_BPS / 100).toFixed(2);

const NAV = [
  { id: "overview", label: "Overview" },
  { id: "lifecycle", label: "Lifecycle" },
  { id: "launch", label: "Launch a token" },
  { id: "bonding", label: "Bonding curve" },
  { id: "graduation", label: "Graduation" },
  { id: "dusk", label: "Omnipair Dusk" },
  { id: "trading", label: "Trading" },
  { id: "positions", label: "Positions & risk" },
  { id: "fees", label: "Fees & supply" },
  { id: "networks", label: "Networks" },
  { id: "risks", label: "Risks" },
  { id: "faq", label: "FAQ" },
  { id: "links", label: "Links" },
] as const;

function External({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[#c8e6ff] underline-offset-2 hover:underline"
    >
      {children}
    </a>
  );
}

function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h2
      id={id}
      className="scroll-mt-24 border-t border-white/[0.08] pt-10 text-[1.125rem] font-semibold tracking-[-0.02em] text-white first:border-t-0 first:pt-0"
    >
      {children}
    </h2>
  );
}

function H3({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="mt-6 text-[14px] font-semibold tracking-tight text-white/90">
      {children}
    </h3>
  );
}

function P({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-3 text-[14px] leading-relaxed text-white/55">{children}</p>
  );
}

function Ul({ children }: { children: React.ReactNode }) {
  return (
    <ul className="mt-3 list-disc space-y-2 pl-5 text-[14px] leading-relaxed text-white/55">
      {children}
    </ul>
  );
}

function StatTable({
  rows,
}: {
  rows: { label: string; value: React.ReactNode }[];
}) {
  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-white/[0.08]">
      <table className="w-full text-left text-[13px]">
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={row.label}
              className={cn(
                "border-white/[0.06]",
                i > 0 && "border-t",
                i % 2 === 0 ? "bg-white/[0.02]" : "bg-transparent"
              )}
            >
              <th className="w-[42%] px-3.5 py-2.5 font-medium text-white/45">
                {row.label}
              </th>
              <td className="px-3.5 py-2.5 tabular-nums text-white/80">
                {row.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Callout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-4 border-l border-white/20 pl-4 text-[13px] leading-relaxed text-white/50">
      {children}
    </div>
  );
}

export default function DocsPage() {
  const [active, setActive] = useState<string>("overview");

  useEffect(() => {
    const nodes = NAV.map(n => document.getElementById(n.id)).filter(
      (el): el is HTMLElement => Boolean(el)
    );
    if (nodes.length === 0) return;

    const observer = new IntersectionObserver(
      entries => {
        const visible = entries
          .filter(e => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
        const id = visible[0]?.target.id;
        if (id) setActive(id);
      },
      { rootMargin: "-20% 0px -65% 0px", threshold: [0, 0.25, 0.5, 1] }
    );

    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <div data-tales-page className="min-h-screen bg-[#0a0a0a]">
      <div className="mx-auto flex w-full max-w-5xl gap-10 px-4 pb-16 pt-6 sm:px-6 sm:pt-10 lg:px-8">
        {/* Side nav */}
        <aside className="hidden w-44 shrink-0 lg:block">
          <div className="sticky top-24">
            <p className="mb-3 text-[11px] font-medium uppercase tracking-[0.14em] text-white/30">
              On this page
            </p>
            <nav className="flex flex-col gap-0.5">
              {NAV.map(item => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className={cn(
                    "rounded-md px-2 py-1.5 text-[12.5px] transition-colors",
                    active === item.id
                      ? "bg-white/[0.06] text-white"
                      : "text-white/40 hover:text-white/70"
                  )}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </div>
        </aside>

        {/* Content */}
        <article className="min-w-0 flex-1 max-w-2xl">
          <p className="mb-3 text-[12px] font-medium uppercase tracking-[0.14em] text-white/35">
            Docs
            {IS_DEVNET ? " · Devnet" : ""}
          </p>
          <h1 className="text-[1.75rem] font-semibold tracking-[-0.03em] text-white sm:text-[2rem]">
            How Tales works
          </h1>
          <p className="mt-4 text-[15px] leading-relaxed text-white/50">
            Bonding-curve launches that graduate into{" "}
            <External href="https://docs.omnipair.fi">Omnipair</External> Dusk
            markets — so every graduated token can be traded spot, longed,
            shorted, or borrowed against from the same page.
          </p>

          {/* Mobile TOC */}
          <nav
            aria-label="On this page"
            className="-mx-4 mt-6 flex gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:hidden [&::-webkit-scrollbar]:hidden"
          >
            {NAV.map(item => (
              <a
                key={item.id}
                href={`#${item.id}`}
                className={cn(
                  "h-9 shrink-0 rounded-full border border-white/[0.08] px-3 text-[12.5px] leading-9",
                  active === item.id
                    ? "bg-white/[0.08] text-white"
                    : "text-white/45"
                )}
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="mt-12 space-y-3">
            <H2 id="overview">Overview</H2>
            <P>
              Most Solana launchpads graduate tokens into swap-only AMMs. You
              can buy and sell — and that&apos;s it. Tales changes the
              graduation destination.
            </P>
            <P>
              When a Tales curve fills, liquidity opens an{" "}
              <strong className="font-medium text-white/75">
                Omnipair Dusk market
              </strong>
              : the same pool that prices spot also underwrites isolated
              leverage and collateralized borrowing. No separate perps listing.
              No external oracle listing for the token.
            </P>
            <Ul>
              <li>
                <span className="text-white/70">Creators</span> launch in a few
                clicks and get a full market at graduation — not just a chart.
              </li>
              <li>
                <span className="text-white/70">Traders</span> can go long or
                short the real spot asset, or borrow against collateral in the
                same market.
              </li>
              <li>
                <span className="text-white/70">Liquidity</span> stays unified:
                swaps, borrows, and margin positions share the same reserves.
              </li>
            </Ul>

            <H2 id="lifecycle">Lifecycle</H2>
            <P>Every Tales market moves through the same four stages:</P>
            <ol className="mt-3 list-decimal space-y-3 pl-5 text-[14px] leading-relaxed text-white/55">
              <li>
                <span className="text-white/75">Create</span> — mint + Metaplex
                metadata; full supply sits on the bonding curve.
              </li>
              <li>
                <span className="text-white/75">Bond</span> — the community buys
                and sells on a constant-product curve until net SOL raised hits
                the graduation target ({GRADUATION_SOL} SOL on this build).
              </li>
              <li>
                <span className="text-white/75">Graduate</span> — mint authority
                is revoked; curve liquidity is prepared for the Dusk market
                open.
              </li>
              <li>
                <span className="text-white/75">Trade</span> — spot, long, short,
                and borrow against the same Omnipair market from the token page.
              </li>
            </ol>
            <Callout>
              Explore groups markets as they move from early bonding interest
              into migrated / graduated. Once the Dusk market is linked, the
              token page unlocks Swap and Leverage.
            </Callout>

            <H2 id="launch">Launch a token</H2>
            <P>
              Open{" "}
              <Link
                href="/create"
                className="text-[#c8e6ff] underline-offset-2 hover:underline"
              >
                /create
              </Link>
              , connect a wallet on {IS_DEVNET ? "devnet" : "mainnet"}, and
              submit:
            </P>
            <Ul>
              <li>Name, ticker, optional description and socials</li>
              <li>A still image (PNG, JPEG, WebP, …) uploaded via Pinata/IPFS</li>
              <li>
                A small launch fee ({LAUNCH_FEE_SOL} SOL) plus account rent for
                the mint and PDAs
              </li>
            </Ul>
            <P>
              On-chain, <code className="text-white/70">create_token</code>{" "}
              mints the full fixed supply into the bonding-curve vault. A PDA
              holds mint authority until graduation. Tokens use{" "}
              <strong className="font-medium text-white/70">9 decimals</strong>{" "}
              so they can pair cleanly with WSOL on Dusk.
            </P>

            <H2 id="bonding">Bonding curve</H2>
            <P>
              Pre-graduation trading is a constant-product curve with a{" "}
              {VIRTUAL_SOL} SOL virtual reserve. Buys and sells update virtual
              and real reserves; price rises as SOL is deposited.
            </P>
            <StatTable
              rows={[
                {
                  label: "Virtual SOL",
                  value: `${VIRTUAL_SOL} SOL`,
                },
                {
                  label: "Graduation (this build)",
                  value: `${GRADUATION_SOL} SOL net`,
                },
                {
                  label: "Curve fee",
                  value: `${CURVE_FEE_PCT}% (${TOTAL_FEE_BPS} bps)`,
                },
                {
                  label: "Creator royalty on curve",
                  value: "0%",
                },
                {
                  label: "Sold on curve",
                  value: `${CURVE_SOLD.toLocaleString()} / ${FIXED_SUPPLY.toLocaleString()}`,
                },
              ]}
            />
            <P>
              The curve fee is taken out of each buy and held in the vault,
              separate from tradable reserves. It is not added back into the
              price inventory. There is no creator cut on the curve.
            </P>
            <Callout>
              This build graduates at {GRADUATION_SOL} SOL net with a{" "}
              {CURVE_FEE_PCT}% curve fee. That has to match the deployed
              program.
            </Callout>

            <H2 id="graduation">Graduation</H2>
            <P>
              When net <code className="text-white/70">sol_raised</code> crosses
              the threshold, graduation runs in the same transaction as the
              filling buy:
            </P>
            <Ul>
              <li>Mint authority is revoked — supply cannot increase.</li>
              <li>
                The vault keeps curve SOL plus {POOL_OPEN_FEE_SOL} SOL of curve
                fees for the pool open.
              </li>
              <li>
                Any curve fee above {POOL_OPEN_FEE_SOL} SOL is sent to the
                platform treasury.
              </li>
              <li>
                Opening the Dusk market is a follow-up transaction: reserves are
                released, WSOL + tokens seed the market, and{" "}
                <code className="text-white/70">link_dusk_market</code> stores
                the market address on the token account.
              </li>
              <li>
                Seed size matches the terminal curve price (~
                {CURVE_SEEDED.toLocaleString()} tokens). Remaining vault tokens
                are burned; claimable seed LP is sent to the incinerator.
              </li>
            </Ul>
            <P>
              Until the Dusk market is open and linked, the token page pauses
              graduated swaps so you don&apos;t trade against an empty
              destination.
            </P>

            <H2 id="dusk">Omnipair Dusk</H2>
            <P>
              Tales does not rebuild a margin engine. Graduated markets are{" "}
              <External href="https://docs.omnipair.fi/developers/overview">
                Omnipair Dusk
              </External>{" "}
              markets — an oracle-less generalized AMM that combines:
            </P>
            <Ul>
              <li>Spot swaps against shared reserves</li>
              <li>Collateralized borrow of the opposite asset</li>
              <li>
                Isolated spot-margin leverage (long / short) inside the same
                market
              </li>
            </Ul>
            <P>
              Pricing and risk use in-protocol reserve state and EMA books
              instead of an external price feed. That is what makes leverage
              possible on brand-new, long-tail tokens the moment they graduate —
              without waiting for an oracle or a centralized listing.
            </P>
            <P>
              Base Dusk swap fee on Tales-opened markets:{" "}
              <strong className="font-medium text-white/75">
                {DUSK_SWAP_FEE_PCT}%
              </strong>{" "}
              ({OMNIPAIR_SWAP_FEE_BPS} bps).
            </P>

            <H2 id="trading">Trading</H2>
            <P>
              After graduation, the token page exposes Omnipair-style tabs.
              Bonding markets only show Swap (buy / sell on the curve).
            </P>

            <H3>Spot (Swap)</H3>
            <P>
              Buy or sell against the Dusk pool. Quotes come from live reserves.
              Slippage and depth matter — thin new markets move more.
            </P>

            <H3>Leverage — spot margin</H3>
            <P>
              Spot margin is not a synthetic perpetual. You deposit margin, the
              market borrows the other side, and swaps through the same pool so
              your position holds the <em>real</em> asset as collateral.
            </P>
            <Ul>
              <li>
                <span className="text-[color:var(--op-long)]">Long</span> —
                deposit quote (SOL), borrow more quote, swap into the token,
                hold tokens as collateral.
              </li>
              <li>
                <span className="text-[color:var(--op-short)]">Short</span> —
                deposit the token, borrow more of it, swap to SOL, hold SOL as
                collateral.
              </li>
            </Ul>
            <P>
              Positions are <strong className="font-medium text-white/70">isolated</strong>
              : the most you can lose is the margin in that position. The
              slider is the multiple this deposit can open on this pool. A
              larger deposit clears a lower multiple, because the borrow has to
              fit the cash in the market and the fill has to clear initial
              margin.
            </P>
            <P>
              The pool keeps two prices. The spot on the chart is the price a
              swap would print right now. A new long or short is marked at the
              pool&apos;s risk price, an EMA that can sit well below that spot
              on a thin market. The slider uses the risk price, the pool&apos;s
              swap fee, and the market&apos;s settlement buffer. The token
              amount next to it is the swap the pool will fill. Confirming in
              the wallet sends that same multiple — it is not lowered after you
              sign.
            </P>
            <Callout>
              If the risk price is far under the spot, max leverage looks low
              even when the chart price is higher. That is the pool refusing
              the extra borrow, not a display cap.
            </Callout>

            <H3>Borrow</H3>
            <P>
              The trade panel is Swap and Leverage. A standalone borrow — post
              one side, borrow the other, with no directional ticket — is a
              different Dusk account. If you already have one, it shows under
              Positions and closes on its own. Closing a long does not repay
              it.
            </P>

            <H2 id="positions">Positions & risk</H2>
            <Ul>
              <li>
                Open positions appear on the token page with entry, mark,
                margin, and liquidation context.
              </li>
              <li>
                You can add margin, reduce, or fully close (repay + withdraw) in
                one flow.
              </li>
              <li>
                Liquidations are keeper-executed when equity vs debt breaches
                Omnipair’s health rules. Tales runs a liquidation keeper on a
                short interval for markets opened through this site.
              </li>
              <li>
                Health is pool-native. Collateral is valued at the market&apos;s
                risk price, which can differ from the last swap print.
              </li>
            </Ul>

            <H2 id="fees">Fees & supply</H2>
            <StatTable
              rows={[
                {
                  label: "Total supply",
                  value: `${FIXED_SUPPLY.toLocaleString()} (9 decimals)`,
                },
                {
                  label: "Sold on curve",
                  value: CURVE_SOLD.toLocaleString(),
                },
                {
                  label: "Seeded into Dusk",
                  value: `~${CURVE_SEEDED.toLocaleString()} (rest burned)`,
                },
                {
                  label: "Launch fee",
                  value: `${LAUNCH_FEE_SOL} SOL`,
                },
                {
                  label: "Curve fee",
                  value: `${CURVE_FEE_PCT}% (held in vault)`,
                },
                {
                  label: "Kept for pool open",
                  value: `${POOL_OPEN_FEE_SOL} SOL of curve fees`,
                },
                {
                  label: "Dusk swap fee",
                  value: `${DUSK_SWAP_FEE_PCT}%`,
                },
                {
                  label: "Tales overlay",
                  value: `${PLATFORM_FEE_PCT_LABEL} of the SOL side on site-built pool trades`,
                },
                {
                  label: "Creator curve royalty",
                  value: "None (0%)",
                },
              ]}
            />
            <P>
              The Tales overlay is a SOL transfer added to transactions this
              site builds after the pool is open. Buys pay it on the SOL you
              spend. Sells pay it on the SOL you receive. Opening or closing
              leverage pays it on the SOL margin or the SOL left after
              repayment. It sits on top of the Dusk swap fee, and it is not
              charged on the bonding curve. A wallet that calls Omnipair
              directly does not pay it.
            </P>
            <P>
              Market cap on the site is the live price times the full{" "}
              {FIXED_SUPPLY.toLocaleString()} supply. On a bonding curve that
              price is the curve&apos;s virtual reserves. After graduation it is
              the Dusk spot.
            </P>

            <H2 id="networks">Networks & programs</H2>
            <StatTable
              rows={[
                {
                  label: "This deployment",
                  value: IS_DEVNET ? "Devnet" : "Mainnet",
                },
                {
                  label: "Launchpad program",
                  value: (
                    <span className="break-all font-mono text-[12px]">
                      {PROGRAM_ID}
                    </span>
                  ),
                },
                {
                  label: "Site",
                  value: (
                    <External href="https://www.tales.fun">tales.fun</External>
                  ),
                },
              ]}
            />
            <P>
              Devnet and mainnet use different Dusk program IDs. The launchpad
              binary must be built against the matching Dusk id. If Dusk is
              unavailable on a cluster, older Omnipair V1 bootstrap is a
              fallback path only when explicitly allowed — production Tales
              expects Dusk.
            </P>

            <H2 id="risks">Risks</H2>
            <Ul>
              <li>
                <span className="text-white/70">Smart-contract risk.</span>{" "}
                Omnipair Dusk is experimental software. Treat it as early
                infrastructure — especially with real funds.
              </li>
              <li>
                <span className="text-white/70">Market risk.</span> New tokens
                are extremely volatile. Leverage amplifies losses; you can lose
                your entire margin.
              </li>
              <li>
                <span className="text-white/70">Liquidity risk.</span> Thin
                pools mean worse execution, lower max leverage, and sharper
                liquidation paths.
              </li>
              <li>
                <span className="text-white/70">Oracle-less risk.</span> Pricing
                from the pool itself avoids external oracle failure, but a
                manipulated or illiquid pool is still dangerous — size
                accordingly.
              </li>
              <li>
                <span className="text-white/70">Keeper dependency.</span>{" "}
                Liquidations and some order flows rely on keepers running. Do
                not assume instant fills in fast markets.
              </li>
            </Ul>

            <H2 id="faq">FAQ</H2>
            <H3>Is this a perpetual futures exchange?</H3>
            <P>
              No. Tales exposes <em>spot margin</em> on Omnipair: borrow + swap
              inside the spot market so you hold the underlying asset (or the
              quote) as collateral. Funding and mark mechanics differ from
              CEXes / perps DEXes.
            </P>
            <H3>Can I short before graduation?</H3>
            <P>
              No. Bonding is buy/sell only. Long and short unlock after the Dusk
              market is open.
            </P>
            <H3>Who opens the Omnipair market?</H3>
            <P>
              The platform authority releases graduation reserves and opens the
              Dusk market, then links it on-chain. The token page waits until
              that market exists before enabling graduated trading.
            </P>
            <H3>Do creators earn fees on every trade?</H3>
            <P>
              Not on the Tales curve — creator royalty is 0%. Post-graduation
              pool fees are Omnipair market fees; Tales may charge its site
              overlay separately. Do not assume a perpetual creator cut unless
              the live market parameters say so.
            </P>
            <H3>Where do I manage positions?</H3>
            <P>
              On each token page: open from the trade panel, review and close
              from the positions list. The dashboard aggregates activity across
              markets you&apos;ve touched.
            </P>

            <H2 id="links">Links</H2>
            <Ul>
              <li>
                <External href="https://docs.omnipair.fi/developers/overview">
                  Omnipair developer overview
                </External>
              </li>
              <li>
                <External href="https://docs.omnipair.fi/developers/sdk">
                  Omnipair TypeScript SDK
                </External>
              </li>
              <li>
                <External href="https://docs.omnipair.fi/use-cases/leveraging">
                  Leveraging on Omnipair
                </External>
              </li>
              <li>
                <External href="https://docs.omnipair.fi/use-cases/borrowing">
                  Borrowing on Omnipair
                </External>
              </li>
              <li>
                <External href="https://github.com/omnipair">
                  Omnipair on GitHub
                </External>
              </li>
              <li>
                <External href="https://x.com/Talesdotfun">
                  Tales on X
                </External>
              </li>
            </Ul>

            <div className="mt-12 flex flex-wrap gap-3 border-t border-white/10 pt-8">
              <Link
                href="/create"
                className="rounded-full bg-[#f4f4f5] px-4 py-2 text-sm font-semibold text-[#0a0a0a] transition-colors hover:bg-white"
              >
                Launch a token
              </Link>
              <Link
                href="/launches"
                className="rounded-full border border-white/20 px-4 py-2 text-sm font-semibold text-white/80 transition-colors hover:border-white/35 hover:bg-white/5"
              >
                Explore markets
              </Link>
            </div>
          </div>
        </article>
      </div>
    </div>
  );
}
