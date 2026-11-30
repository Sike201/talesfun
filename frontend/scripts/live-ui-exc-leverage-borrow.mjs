/**
 * Live UI test harness for tales.fun leverage + borrow using EXC (phantom.json).
 * Injects a Wallet-Standard EXC wallet into Chromium, drives the real site UI,
 * signs real txs, screenshots, and writes a bug-report JSON.
 *
 *   npx playwright install chromium   # once
 *   node --env-file=.env.local scripts/live-ui-exc-leverage-borrow.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  VersionedTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".e2e-tmp/live-ui-exc");
const REPORT = path.join(OUT_DIR, "bug-report.json");
const BASE = process.env.TALES_URL || "https://www.tales.fun";

const MARKETS = [
  {
    name: "TALESFUN",
    mint: "vgACbDyQWY6hK3rK2WDxfc2PbGNnTTKvKAjwgsS11Ez",
  },
  {
    name: "GRAD",
    mint: "E2ETQHyxfb223BYgoVzbTBtoVLLU91NXhfoRaWUesmtt",
  },
];

function loadExc() {
  const secret = JSON.parse(
    fs.readFileSync(
      path.join(process.env.HOME, ".config/solana/phantom.json"),
      "utf8"
    )
  );
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function balSnapshot(connection, kp, mint) {
  const sol = (await connection.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  let token = null;
  try {
    const ata = getAssociatedTokenAddressSync(new PublicKey(mint), kp.publicKey);
    const b = await connection.getTokenAccountBalance(ata);
    token = b.value.uiAmount;
  } catch {
    token = null;
  }
  return { sol, token, mint, wallet: kp.publicKey.toBase58() };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const exc = loadExc();
  const rpc =
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const report = {
    startedAt: new Date().toISOString(),
    site: BASE,
    wallet: exc.publicKey.toBase58(),
    rpcHost: rpc.split("?")[0],
    cases: [],
    bugs: [],
  };

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);

  // Sign in Node — browser wallet calls these via exposeFunction.
  await page.exposeFunction("__excPubkey", () => exc.publicKey.toBase58());
  await page.exposeFunction("__excPubkeyBytes", () =>
    Array.from(exc.publicKey.toBytes())
  );
  await page.exposeFunction("__excSignTx", async b64 => {
    const raw = Buffer.from(b64, "base64");
    try {
      const vtx = VersionedTransaction.deserialize(raw);
      vtx.sign([exc]);
      return Buffer.from(vtx.serialize()).toString("base64");
    } catch {
      const tx = Transaction.from(raw);
      tx.partialSign(exc);
      return Buffer.from(
        tx.serialize({ requireAllSignatures: false, verifySignatures: false })
      ).toString("base64");
    }
  });
  await page.exposeFunction("__excSignAll", async b64s => {
    const out = [];
    for (const b64 of b64s) {
      const raw = Buffer.from(b64, "base64");
      try {
        const vtx = VersionedTransaction.deserialize(raw);
        vtx.sign([exc]);
        out.push(Buffer.from(vtx.serialize()).toString("base64"));
      } catch {
        const tx = Transaction.from(raw);
        tx.partialSign(exc);
        out.push(
          Buffer.from(
            tx.serialize({
              requireAllSignatures: false,
              verifySignatures: false,
            })
          ).toString("base64")
        );
      }
    }
    return out;
  });

  await page.addInitScript(() => {
    const icon =
      "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgZmlsbD0iIzAwZiIvPjwvc3ZnPg==";

    function b64ToBytes(b64) {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function bytesToB64(bytes) {
      const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      let s = "";
      for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
      return btoa(s);
    }

    let account = null;
    const listeners = { change: new Set() };

    async function makeAccount() {
      const address = await window.__excPubkey();
      const publicKey = Uint8Array.from(await window.__excPubkeyBytes());
      return {
        address,
        publicKey,
        chains: ["solana:devnet", "solana:mainnet"],
        features: [
          "solana:signTransaction",
          "solana:signAndSendTransaction",
          "solana:signMessage",
        ],
      };
    }

    const wallet = {
      version: "1.0.0",
      name: "EXC Test Wallet",
      icon,
      chains: ["solana:devnet", "solana:mainnet"],
      features: {
        "standard:connect": {
          version: "1.0.0",
          connect: async () => {
            account = await makeAccount();
            for (const l of listeners.change) l({ accounts: wallet.accounts });
            return { accounts: wallet.accounts };
          },
        },
        "standard:disconnect": {
          version: "1.0.0",
          disconnect: async () => {
            account = null;
            for (const l of listeners.change) l({ accounts: [] });
          },
        },
        "standard:events": {
          version: "1.0.0",
          on: (event, listener) => {
            listeners[event]?.add(listener);
            return () => listeners[event]?.delete(listener);
          },
        },
        "solana:signTransaction": {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs) => {
            const results = [];
            for (const input of inputs) {
              const bytes =
                input.transaction instanceof Uint8Array
                  ? input.transaction
                  : new Uint8Array(input.transaction);
              const signed = await window.__excSignTx(bytesToB64(bytes));
              results.push({ signedTransaction: b64ToBytes(signed) });
            }
            return results;
          },
        },
        "solana:signMessage": {
          version: "1.0.0",
          signMessage: async () => {
            throw new Error("signMessage not supported in EXC harness");
          },
        },
      },
    };
    Object.defineProperty(wallet, "accounts", {
      enumerable: true,
      get() {
        return account ? [account] : [];
      },
    });

    class RegisterWalletEvent extends Event {
      constructor(callback) {
        super("wallet-standard:register-wallet", {
          bubbles: false,
          cancelable: false,
          composed: false,
        });
        this._detail = callback;
      }
      get detail() {
        return this._detail;
      }
      get type() {
        return "wallet-standard:register-wallet";
      }
      preventDefault() {
        throw new Error("preventDefault cannot be called");
      }
      stopImmediatePropagation() {
        throw new Error("stopImmediatePropagation cannot be called");
      }
      stopPropagation() {
        throw new Error("stopPropagation cannot be called");
      }
    }

    const callback = ({ register }) => register(wallet);
    try {
      window.dispatchEvent(new RegisterWalletEvent(callback));
    } catch (e) {
      console.error("register-wallet dispatch failed", e);
    }
    try {
      window.addEventListener("wallet-standard:app-ready", ({ detail: api }) =>
        callback(api)
      );
    } catch (e) {
      console.error("app-ready listener failed", e);
    }
    window.__EXC_WALLET_INJECTED__ = true;
  });

  page.on("pageerror", err => {
    report.pageErrors = report.pageErrors || [];
    report.pageErrors.push(String(err));
  });
  page.on("console", msg => {
    const t = msg.text();
    if (/error|fail|reject|insufficient|leverage|borrow|opened|sig|\[borrow\]/i.test(t)) {
      report.console = report.console || [];
      report.console.push({ type: msg.type(), text: t, t: Date.now() });
    }
  });

  async function shot(name) {
    const p = path.join(OUT_DIR, `${name}.png`);
    await page.screenshot({ path: p, fullPage: false });
    return p;
  }

  async function isAdapterConnected() {
    // Connected iff trade panel no longer shows Select Wallet and shows a trade CTA.
    const selectCount = await page
      .getByRole("button", { name: /^Select Wallet$/i })
      .count();
    if (selectCount > 0) return false;
    const tradeCta = await page
      .getByRole("button", {
        name: /Swap |Open [\d.]+x |Borrow [\d.]+ SOL|Borrow SOL|Close Long|Close Short|Market close/i,
      })
      .count();
    // Wallet balances strip appears when connected
    const balStrip = await page.evaluate(() =>
      /WALLET SOL/i.test(document.body.innerText)
    );
    return tradeCta > 0 || balStrip;
  }

  async function connectWallet() {
    if (await isAdapterConnected()) return true;

    // Prefer the trade-panel Select Wallet (ensures that panel connects)
    const panelSelect = page.getByRole("button", { name: /^Select Wallet$/i }).last();
    const headerConnect = page.getByRole("button", { name: /Connect wallet/i }).first();
    if (await panelSelect.isVisible().catch(() => false)) {
      await panelSelect.click({ timeout: 10000 });
    } else if (await headerConnect.isVisible().catch(() => false)) {
      await headerConnect.click({ timeout: 10000 });
    } else {
      await shot("connect-no-button");
      return false;
    }
    await sleep(1000);

    const excBtn = page.getByText("EXC Test Wallet", { exact: false }).first();
    if (!(await excBtn.isVisible().catch(() => false))) {
      await shot("connect-modal-no-wallet");
      return false;
    }
    await excBtn.click();
    await sleep(2000);

    // Wait until Select Wallet is gone / Open CTA appears
    for (let i = 0; i < 15; i++) {
      if (await isAdapterConnected()) return true;
      await sleep(400);
    }
    await shot("connect-still-select-wallet");
    return await isAdapterConnected();
  }

  async function readUiSummary() {
    return page.evaluate(() => {
      const text = document.body?.innerText?.slice(0, 8000) || "";
      return {
        url: location.href,
        hasLeverage: /Leverage/i.test(text),
        hasBorrow: /Borrow/i.test(text),
        connectedHint: /EXC|Disconnect|exc\.\.|Copy address/i.test(text),
        toastish: Array.from(document.querySelectorAll("[data-sonner-toast], .Toaster, [class*='toast']"))
          .map(e => e.textContent)
          .slice(0, 5),
        snippet: text.replace(/\s+/g, " ").slice(0, 1500),
      };
    });
  }

  async function openLongFlow(market, opts) {
    const caseLog = {
      market: market.name,
      mint: market.mint,
      action: "open_long",
      opts,
      steps: [],
      expected: "Long opens; wallet debited collateral tokens (not full notional); position shows size/entry/margin/lev/liq",
      actual: null,
      sigs: [],
      severity: null,
      screenshots: [],
    };
    const url = `${BASE}/token/${market.mint}`;
    const before = await balSnapshot(connection, exc, market.mint);
    caseLog.balancesBefore = before;

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(2500);
    // Clear local-only position cache so Open form is available; on-chain state still authoritative
    await page.evaluate(() => {
      try {
        for (const k of Object.keys(localStorage)) {
          if (/position|higher/i.test(k)) localStorage.removeItem(k);
        }
      } catch {}
    });
    caseLog.screenshots.push(await shot(`${market.name}-01-loaded`));

    const connected = await connectWallet();
    caseLog.steps.push({ step: "connect", ok: connected });
    if (!connected) {
      caseLog.actual = "Could not connect EXC wallet in UI (Wallet Standard not detected)";
      caseLog.severity = "blocker";
      report.cases.push(caseLog);
      report.bugs.push(caseLog);
      return caseLog;
    }
    await sleep(1500);
    caseLog.screenshots.push(await shot(`${market.name}-02-connected`));

    // Leverage tab + ensure adapter connected for this panel
    await page.getByRole("button", { name: /^Leverage$/i }).click();
    await sleep(600);
    const reconnected = await connectWallet();
    caseLog.steps.push({ step: "reconnect_on_leverage", ok: reconnected });
    if (!reconnected) {
      caseLog.actual = "Wallet not connected in Leverage panel (Select Wallet persists)";
      caseLog.severity = "high";
      caseLog.bugs = [
        {
          id: "ui_wallet_not_connected_in_trade_panel",
          severity: "high",
          detail: "Select Wallet remains after EXC wallet selection",
        },
      ];
      report.bugs.push({ ...caseLog.bugs[0], market: market.name, case: "open_long" });
      report.cases.push(caseLog);
      return caseLog;
    }
    // Wait for deposit balance to populate (Balance > 0)
    for (let i = 0; i < 20; i++) {
      const avail = await page.evaluate(() => {
        const m = document.body.innerText.match(/Balance\s+([\d,.]+)/);
        return m ? m[1] : null;
      });
      if (avail && avail !== "0" && avail !== "0.0000") break;
      await sleep(500);
    }

    // If UI already in close mode from on-chain/local, market-close first
    const closeLong = page.getByRole("button", { name: /Close Long|Market close/i });
    if (await closeLong.first().isVisible().catch(() => false)) {
      caseLog.steps.push({ step: "preexisting_position_closing" });
      const b0 = await balSnapshot(connection, exc, market.mint);
      await closeLong.first().click();
      await sleep(15000);
      const b1 = await balSnapshot(connection, exc, market.mint);
      caseLog.preClose = {
        before: b0,
        after: b1,
        delta: { sol: b1.sol - b0.sol, token: (b1.token ?? 0) - (b0.token ?? 0) },
      };
      await shot(`${market.name}-02b-after-preclose`);
      const openTab = page.getByRole("button", { name: /^Open$/i });
      if (await openTab.isVisible().catch(() => false)) await openTab.click();
      await sleep(500);
    }
    // Long
    const longBtn = page.getByRole("button", { name: /^Long$/i }).first();
    if (await longBtn.isVisible().catch(() => false)) await longBtn.click();
    await sleep(400);

    // Set leverage if slider/input exists
    if (opts.leverage) {
      const levInput = page.locator('input[type="range"]').first();
      if (await levInput.isVisible().catch(() => false)) {
        await levInput.fill(String(opts.leverage)).catch(async () => {
          await levInput.evaluate((el, v) => {
            el.value = v;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }, String(opts.leverage));
        });
      }
    }

    // Size input — You long (TOKEN size); deposit is SOL (quote margin)
    const sizeBox = page.getByPlaceholder("0").first();
    await sizeBox.click();
    await sizeBox.fill("");
    await sizeBox.type(String(opts.sizeTokens), { delay: 20 });
    await sleep(600);
    caseLog.screenshots.push(await shot(`${market.name}-03-sized-lev${opts.leverage}`));
    caseLog.uiBeforeSubmit = await readUiSummary();

    // Capture preview labels
    const preview = await page.evaluate(() => {
      const body = document.body.innerText;
      const grab = (re) => {
        const m = body.match(re);
        return m ? m[0] : null;
      };
      return {
        youDeposit: grab(/You deposit[\s\S]{0,80}/i),
        position: grab(/Position[\s\S]{0,80}/i),
        liq: grab(/Liq[\s\S]{0,60}/i),
        margin: grab(/Margin[\s\S]{0,60}/i),
        fee: grab(/Fee[\s\S]{0,60}/i),
        button: Array.from(document.querySelectorAll("button"))
          .map(b => b.textContent?.trim())
          .filter(Boolean)
          .slice(0, 30),
      };
    });
    caseLog.preview = preview;

    // Click open / long CTA — label like "Open 2.0x Long"
    const cta = page.locator("button").filter({ hasText: /Open [\d.]+x Long/i }).first();
    let ctaText = (await cta.textContent().catch(() => "")) || "";
    if (!ctaText) {
      const fallback = page.locator("button").filter({ hasText: /Open .*Long/i }).first();
      ctaText = (await fallback.textContent().catch(() => "")) || "";
    }
    caseLog.steps.push({
      step: "click_cta",
      ctaText,
      disabled: await cta.isDisabled().catch(() => null),
    });

    const toasts = [];
    page.on("console", msg => {
      const t = msg.text();
      if (/toast|error|opened|fail|reject|Long|sig/i.test(t)) toasts.push(t);
    });

    if (await cta.isVisible().catch(() => false)) {
      await cta.click({ timeout: 10000 }).catch(async e => {
        caseLog.steps.push({ step: "cta_click_error", error: String(e) });
      });
    } else {
      caseLog.steps.push({ step: "cta_missing" });
      await page
        .locator("button")
        .filter({ hasText: /Open .*Long/i })
        .last()
        .click()
        .catch(() => {});
    }

    // Wait for Opening… to finish or error toast
    for (let i = 0; i < 40; i++) {
      await sleep(1000);
      const opening = await page.getByText("Opening…").count();
      const closed = await page.getByText(/Close Long/i).count();
      if (!opening && (closed > 0 || i > 5)) {
        if (closed > 0 || i > 12) break;
      }
    }
    caseLog.toasts = toasts.slice(-20);
    caseLog.screenshots.push(await shot(`${market.name}-04-after-submit`));

    // Poll balance change / recent sigs
    await sleep(5000);
    const after = await balSnapshot(connection, exc, market.mint);
    caseLog.balancesAfter = after;
    caseLog.delta = {
      sol: after.sol - before.sol,
      token: (after.token ?? 0) - (before.token ?? 0),
    };
    caseLog.uiAfter = await readUiSummary();

    // Recent signatures from chain
    const sigs = await connection.getSignaturesForAddress(exc.publicKey, { limit: 8 });
    caseLog.recentSigs = sigs.map(s => ({
      signature: s.signature,
      err: s.err,
      memo: s.memo,
      blockTime: s.blockTime,
    }));
    caseLog.sigs = caseLog.recentSigs
      .filter(s => !s.err && (s.blockTime || 0) * 1000 > Date.now() - 180000)
      .map(s => s.signature);

    // Heuristic bug detection — quote-margin long: expect SOL debit, not token margin.
    const solSpent = -caseLog.delta.sol;
    const uiDep = (() => {
      try {
        const t = caseLog.preview?.youDeposit || "";
        const m = String(t).match(/([\d.]+)\s*SOL/i);
        return m ? Number(m[1]) : null;
      } catch { return null; }
    })();
    if (solSpent < 0.005 && Math.abs(caseLog.delta.token) < 1) {
      caseLog.bugs = caseLog.bugs || [];
      caseLog.bugs.push({
        id: "long_no_balance_change",
        severity: "high",
        detail: "No SOL debit after open long attempt (quote-margin model)",
      });
    }
    if (caseLog.delta.token < -1000 && solSpent < 0.005) {
      caseLog.bugs = caseLog.bugs || [];
      caseLog.bugs.push({
        id: "long_still_token_margin",
        severity: "high",
        detail: `Token debit ${caseLog.delta.token} with negligible SOL spend — not Omnipair quote-margin`,
      });
    }
    if (uiDep != null && solSpent > 0) {
      const ok = solSpent > uiDep * 0.6 && solSpent < uiDep + 0.04;
      caseLog.consistency = { uiDepositSol: uiDep, solSpent, ok };
      if (!ok) {
        caseLog.bugs = caseLog.bugs || [];
        caseLog.bugs.push({
          id: "long_ui_vs_wallet_sol_mismatch",
          severity: "medium",
          detail: `UI deposit ${uiDep} SOL vs wallet spent ${solSpent.toFixed(6)}`,
        });
      }
    }
    caseLog.actual = `SOL Δ ${caseLog.delta.sol.toFixed(6)}, token Δ ${caseLog.delta.token}; sigs=${caseLog.sigs.length}; ui=${caseLog.uiAfter?.snippet?.slice(0, 200)}`;
    if (caseLog.bugs?.length) {
      caseLog.severity = caseLog.bugs[0].severity;
      report.bugs.push(...caseLog.bugs.map(b => ({ ...b, market: market.name, case: "open_long" })));
    }
    report.cases.push(caseLog);
    return caseLog;
  }

  async function borrowFlow(market, opts) {
    const caseLog = {
      market: market.name,
      mint: market.mint,
      action: "borrow",
      opts,
      steps: [],
      expected: opts.collateral
        ? "Deposit collateral then borrow SOL at chosen LTV"
        : "Borrow without collateral should be blocked or fail safely",
      actual: null,
      sigs: [],
      screenshots: [],
    };
    const before = await balSnapshot(connection, exc, market.mint);
    caseLog.balancesBefore = before;
    await page.goto(`${BASE}/token/${market.mint}`, { waitUntil: "domcontentloaded" });
    await sleep(2000);
    await connectWallet();
    await sleep(1000);
    await page.getByRole("button", { name: /^Borrow$/i }).click();
    await sleep(600);
    const reconnected = await connectWallet();
    caseLog.steps.push({ step: "reconnect_on_borrow", ok: reconnected });
    caseLog.screenshots.push(await shot(`${market.name}-borrow-01`));

    if (opts.collateral != null) {
      // Collateral field is typically the second number input on borrow panel
      const inputs = page.locator('input[type="number"]');
      const count = await inputs.count();
      const collInput = count >= 2 ? inputs.nth(1) : page.getByPlaceholder("0").last();
      await collInput.click();
      await collInput.fill(String(opts.collateral));
    } else {
      const inputs = page.locator('input[type="number"]');
      const count = await inputs.count();
      const collInput = count >= 2 ? inputs.nth(1) : page.getByPlaceholder("0").last();
      await collInput.click();
      await collInput.fill("0");
    }
    await sleep(800);
    caseLog.screenshots.push(await shot(`${market.name}-borrow-02-filled`));
    caseLog.preview = await page.evaluate(() => document.body.innerText.slice(0, 2500));

    const cta = page
      .locator("button")
      .filter({ hasText: /Borrow [\d.]+ SOL|Borrow SOL|^Borrow$/i })
      .last();
    const disabled = await cta.isDisabled().catch(() => false);
    caseLog.steps.push({
      step: "cta_state",
      disabled,
      text: await cta.textContent().catch(() => ""),
      connected: reconnected,
    });
    if (reconnected && !disabled) {
      await cta.click().catch(() => {});
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        if ((await page.getByText(/Borrowing…|Borrowed/i).count()) === 0 && i > 3) break;
      }
    }
    caseLog.screenshots.push(await shot(`${market.name}-borrow-03-after`));
    const after = await balSnapshot(connection, exc, market.mint);
    caseLog.balancesAfter = after;
    caseLog.delta = {
      sol: after.sol - before.sol,
      token: (after.token ?? 0) - (before.token ?? 0),
    };
    const sigs = await connection.getSignaturesForAddress(exc.publicKey, { limit: 6 });
    caseLog.recentSigs = sigs.map(s => ({
      signature: s.signature,
      err: s.err,
      blockTime: s.blockTime,
    }));
    caseLog.actual = `disabled=${disabled}; SOL Δ ${caseLog.delta.sol}; token Δ ${caseLog.delta.token}`;

    if (!opts.collateral && !disabled && caseLog.delta.sol > 0.001) {
      caseLog.bugs = [{
        id: "borrow_without_collateral_succeeded",
        severity: "critical",
        detail: "Borrowed SOL with 0 collateral",
      }];
      report.bugs.push({ ...caseLog.bugs[0], market: market.name });
    }
    if (opts.collateral && caseLog.delta.token >= 0 && Math.abs(caseLog.delta.sol) < 0.0001 && !disabled) {
      caseLog.bugs = [{
        id: "borrow_no_effect",
        severity: "high",
        detail: "Borrow CTA enabled but balances unchanged",
      }];
      report.bugs.push({ ...caseLog.bugs[0], market: market.name });
    }
    report.cases.push(caseLog);
    return caseLog;
  }

  try {
    // Probe on a token page (wallet modal is reliable there)
    await page.goto(`${BASE}/token/${MARKETS[0].mint}`, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await sleep(2500);
    report.injectionOk = await page.evaluate(() => !!window.__EXC_WALLET_INJECTED__);
    await shot("00-token-loaded");
    const connectedHome = await connectWallet();
    report.connectedOnHome = connectedHome;
    await shot("00-after-connect-attempt");
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    if (!connectedHome) {
      fs.writeFileSync(path.join(OUT_DIR, "connect-modal.html"), await page.content());
      throw new Error("Failed to connect EXC wallet in UI");
    }

    // Capture sig watermark so we only attribute new txs
    const sigWatermark = async () => {
      const sigs = await connection.getSignaturesForAddress(exc.publicKey, {
        limit: 1,
      });
      return sigs[0]?.signature || null;
    };
    report.sigWatermarkStart = await sigWatermark();

    const longCases = [
      { sizeTokens: 50000, leverage: 1.5 },
      { sizeTokens: 200000, leverage: 1.8 },
    ];
    for (const market of MARKETS) {
      for (const opts of longCases) {
        await openLongFlow(market, opts);
        fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
      }
    }

    for (const market of MARKETS) {
      await borrowFlow(market, { collateral: null });
      fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
      await borrowFlow(market, { collateral: 80000, ltv: 20 });
      fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    }

    // Partial close / add margin if a position is open on TALESFUN
    await page.goto(`${BASE}/token/${MARKETS[0].mint}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2000);
    await connectWallet();
    await page.getByRole("button", { name: /^Leverage$/i }).click();
    await sleep(1000);
    await shot("post-close-panel");
    const closeBtn = page.locator("button").filter({ hasText: /Close|Reduce|Remove margin|Add margin/i });
    const closeCount = await closeBtn.count();
    report.closeControlsVisible = closeCount;
    if (closeCount > 0) {
      const before = await balSnapshot(connection, exc, MARKETS[0].mint);
      await closeBtn.first().click().catch(() => {});
      await sleep(10000);
      await shot("post-close-after");
      const after = await balSnapshot(connection, exc, MARKETS[0].mint);
      report.closeAttempt = {
        before,
        after,
        delta: { sol: after.sol - before.sol, token: (after.token ?? 0) - (before.token ?? 0) },
      };
    }

    report.finishedAt = new Date().toISOString();
    report.finalBalances = {};
    for (const m of MARKETS) {
      report.finalBalances[m.name] = await balSnapshot(connection, exc, m.mint);
    }
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    console.log("REPORT", REPORT);
    console.log("BUGS", report.bugs.length, JSON.stringify(report.bugs, null, 2));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
