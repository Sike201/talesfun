# Tales

Bonding-curve launches that graduate into [Omnipair](https://docs.omnipair.fi) Dusk markets. After graduation a token can be traded spot, longed, shorted, or borrowed against from the same page.

The site is [tales.fun](https://www.tales.fun). The Anchor program is still `higher-launchpad` (program id `72bwK5ffBy2vRTu694L8WtQ6xaXYA8ePJtxB34fnV2wv` on devnet).

---

## How a token moves

1. **Create.** `/create` uploads image and Metaplex metadata to Pinata, then calls `create_token`. The mint is 9 decimals so it can pair with WSOL on Dusk. The full supply is minted to a bonding-curve vault. A PDA holds mint authority.
2. **Bond.** Buys and sells are a constant-product curve with a 30 SOL virtual reserve. A 1% fee stays in the vault as liquidity. There is no creator royalty on the curve (`CREATOR_FEE_BPS = 0`).
3. **Graduate in the same transaction** once `sol_raised` crosses the threshold. `graduate` (also run inside `buy`) takes a 2% platform fee from the curve’s real SOL, revokes mint authority, and records a placeholder pool address. Pool creation is a later transaction.
4. **Open the Dusk market.** `release_graduation_reserves` moves SOL and the token amount that matches the terminal curve price to the graduating wallet, and burns the rest of the vault. The client then opens a Dusk market with `@omnipair/dusk-sdk` and `link_dusk_market` stores that market on the token account. Claimable srLP is sent to the incinerator.
5. **Trade the market.** Spot, long, short, borrow, and close go through Dusk. Tales adds a 0.30% SOL overlay on transactions this site builds. That overlay is a client transfer to `NEXT_PUBLIC_PLATFORM_FEE_WALLET`. A wallet that calls Omnipair directly does not pay it.

If Dusk is not executable on the cluster, bootstrap can fall back to an Omnipair V1 `initialize` CPI (`bootstrap_omnipair_pool`). `NEXT_PUBLIC_REQUIRE_DUSK=1` refuses that fallback. Devnet and mainnet use different Dusk program ids, and the launchpad binary must be built with the matching id (see below).

The directory, token page, and dashboard read Supabase (`tokens`, `trades`) and refresh phase and pool address from chain. Vercel Cron hits `/api/keeper/liquidate` every minute. GitHub Actions still hits that route and `/api/cron/omnipair-trades` about every five minutes.

---

## Economics

| | |
|---|---|
| Supply | 1,000,000,000 tokens, 9 decimals |
| Sold on the curve | 793,100,000 |
| Seeded into the Dusk market | 206,900,000 (sized to the terminal curve price; the rest of the vault is burned) |
| Virtual SOL | 30 |
| Graduation | 85 SOL in a production build. Cargo feature `dev-graduation` lowers this to 5 SOL for devnet. `NEXT_PUBLIC_GRADUATION_SOL` must match the binary you deployed. |
| Curve fee | 1%, kept in the vault |
| Graduation fee | 2% of real SOL in the vault, sent to the platform fee recipient set in `initialize_platform` |
| Dusk swap fee | 30 bps, set when the market is opened |
| Tales overlay | 30 bps on site-built market transactions |

Mint authority is revoked at graduation. Supply does not increase after that.

---

## Repo

```
higherdotrun/
├── frontend/          Next.js app (App Router)
│   └── src/
│       ├── app/       /, /launches, /create, /token/[id], /dashboard, /docs, /writing
│       │   └── api/   tokens, trades, Pinata upload, candles, keepers
│       ├── components/
│       └── lib/       program client, Dusk graduation, Omnipair trading
├── program/           Anchor program `higher-launchpad`
│   └── programs/higher-launchpad/src/lib.rs
└── supabase-schema.sql
```

Frontend stack: Next.js 16, React 19, Tailwind 4, Anchor, `@solana/web3.js`, `@omnipair/dusk-sdk`, Supabase, Pinata.

---

## Run the frontend

```bash
cd frontend
cp .env.example .env.local
npm install
npm run dev
```

The devnet app expects a paid or public devnet RPC, the program id above, Supabase, and a Pinata JWT. See `frontend/.env.example`. `NEXT_PUBLIC_NETWORK` defaults the UI to devnet when unset. Wallet RPC falls back to public devnet only when `NEXT_PUBLIC_SOLANA_RPC_URL` is empty.

---

## Program

Anchor 1.0. `[provider] cluster` in `program/Anchor.toml` is `devnet`.

```bash
cd program
anchor build
anchor deploy --provider.cluster devnet
```

Build flags in `program/programs/higher-launchpad/Cargo.toml`:

| Feature | Effect |
|---|---|
| *(default)* | Graduation at 85 SOL. `link_dusk_market` accepts devnet Dusk `9gEvWS1Vqxmd9qr9w5KpEN2PGcn9DN1rE5NptD1ZcqXH`. |
| `dev-graduation` | Graduation at 5 SOL. Do not use this on mainnet. |
| `dusk-mainnet` | Pins Dusk to mainnet `DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj`. Required for a mainnet binary. Devnet Dusk and mainnet Dusk are not interchangeable. |

`initialize_platform` runs once. The signer becomes platform authority, and the pubkey passed in is the graduation fee recipient. Call it from the authority wallet you intend to keep. The button on `/create` currently passes the connected wallet.

---

## License

MIT
