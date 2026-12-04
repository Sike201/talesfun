"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useWallet, useConnection } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import {
  Upload, Bird, Send, Globe, Zap, AlertCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { FIXED_SUPPLY, GRADUATION_SOL, TOTAL_FEE_BPS } from "@/types";
import toast from "react-hot-toast";
import Image from "next/image";
import type { AnchorProvider } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { useProgram } from "@/hooks/useProgram";
import {
  isTransientConfirmationFailure,
  sendRawTransactionWithPollingConfirm,
  signatureFromSignedLegacyTransaction,
} from "@/lib/txConfirmPoll";
import {
  getMetadataPDA,
  getMintAuthorityPDA,
  getSolVaultPDA,
  getTokenStatePDA,
  getPlatformPDA,
  getReadOnlyProgram,
} from "@/lib/program";
import CoinPreview from "@/components/landing/CoinPreview";
import {
  compressTokenImage,
  IMAGE_FILE_ACCEPT,
  IMAGE_TYPE_ERROR,
  MAX_IMAGE_UPLOAD_BYTES,
  isAllowedTokenImageType,
} from "@/lib/compressImage";
import {
  buildLaunchFeeTransferIx,
  CREATE_ACCOUNT_RENT_SOL,
  LAUNCH_FEE_SOL,
  platformFeeRecipient,
} from "@/lib/platformFee";
import { websiteHref, xHandle } from "@/lib/socialLinks";
import {
  buildOpeningBuyInstruction,
  type BondingBuyIxPreview,
} from "@/lib/bondingSwap";
import { persistLaunchpadTrade } from "@/lib/persistLaunchpadTrade";
import { walletCanLaunch } from "@/lib/launchAllowlist";

interface FormData {
  name: string;
  ticker: string;
  description: string;
  image: File | null;
  imagePreview: string;
  twitter: string;
  telegram: string;
  website: string;
  creatorFeeRecipient: string;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

async function confirmTokenStateExists(
  connection: Connection,
  mint: PublicKey,
  maxAttempts = 6,
  delayMs = 500
): Promise<boolean> {
  const ro = getReadOnlyProgram(connection);
  const [pda] = getTokenStatePDA(mint);
  for (let i = 0; i < maxAttempts; i++) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (ro.account as any).tokenState.fetch(pda);
      return true;
    } catch {
      if (i < maxAttempts - 1) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return false;
}

export default function CreatePage() {
  useEffect(() => {
    console.log("[tales.fun] FRONTEND create page loaded");
  }, []);

  const router = useRouter();
  const { connected, publicKey } = useWallet();
  const { connection } = useConnection();
  const program = useProgram();
  const [isLaunching, setIsLaunching] = useState(false);
  const [launchStep, setLaunchStep] = useState<"idle" | "launching" | "submitted">("idle");
  const [openingBuySol, setOpeningBuySol] = useState("");
  const [platformReady, setPlatformReady] = useState<boolean | null>(null);
  const [initializingPlatform, setInitializingPlatform] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [form, setForm] = useState<FormData>({
    name: "", ticker: "", description: "", image: null, imagePreview: "",
    twitter: "", telegram: "", website: "", creatorFeeRecipient: "",
  });

  // Check if the on-chain platform PDA is initialized
  useEffect(() => {
    async function checkPlatform() {
      try {
        const [pda] = getPlatformPDA();
        const info = await connection.getAccountInfo(pda);
        setPlatformReady(info !== null);
        if (info) {
          console.log("[tales.fun] Platform PDA found:", pda.toBase58());
        } else {
          console.warn("[tales.fun] Platform PDA not initialized yet:", pda.toBase58());
        }
      } catch {
        setPlatformReady(false);
      }
    }
    checkPlatform();
  }, [connection]);

  const prevWalletKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const next = publicKey?.toBase58() ?? null;
    const prev = prevWalletKeyRef.current;
    prevWalletKeyRef.current = next;
    if (prev === next) return;
    console.log("[wallet] switch", {
      component: "create",
      prev,
      next,
      reset: "isLaunching+launchStep",
    });
    setIsLaunching(false);
    setLaunchStep("idle");
  }, [publicKey?.toBase58()]);

  // Log wallet connection state
  useEffect(() => {
    if (connected && publicKey) {
      console.log("[tales.fun] Wallet connected:", publicKey.toBase58());
    } else {
      console.log("[tales.fun] Wallet not connected");
    }
  }, [connected, publicKey]);

  const launchAllowed = walletCanLaunch(publicKey?.toBase58());

  const handleInitializePlatform = async () => {
    if (!program || !publicKey) return;
    if (!walletCanLaunch(publicKey.toBase58())) {
      toast.error("This wallet is not on the launch waitlist");
      return;
    }
    setInitializingPlatform(true);
    try {
      console.log("[tales.fun] Calling initializePlatform...");
      // Surplus curve fees go to the treasury. The 0.2 SOL pool-open reserve stays in the vault.
      const treasury = platformFeeRecipient();
      const recipient = treasury ?? publicKey;
      const tx = await program.methods
        .initializePlatform(recipient)
        .accountsPartial({})
        .rpc();
      console.log("[tales.fun] initializePlatform TX:", tx);
      toast.success(`Platform initialized! TX: ${tx.slice(0, 8)}...`);
      setPlatformReady(true);
    } catch (error) {
      console.error("[tales.fun] initializePlatform failed:", error);
      toast.error(error instanceof Error ? error.message : "Platform initialization failed");
    } finally {
      setInitializingPlatform(false);
    }
  };

  const set = (key: keyof FormData, value: string) =>
    setForm(prev => ({ ...prev, [key]: value }));

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;

    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      toast.error("Image must be under 3MB");
      input.value = "";
      return;
    }
    if (!isAllowedTokenImageType(file.type)) {
      toast.error(IMAGE_TYPE_ERROR);
      input.value = "";
      return;
    }

    const toastId = toast.loading("Compressing image…");
    try {
      const compressed = await compressTokenImage(file);
      const reader = new FileReader();
      reader.onload = ev => {
        setForm(prev => ({
          ...prev,
          image: compressed,
          imagePreview: ev.target?.result as string,
        }));
        const kb = Math.round(compressed.size / 1024);
        toast.success(`Image ready · ${kb}KB`, { id: toastId });
      };
      reader.onerror = () => {
        toast.error("Could not preview image", { id: toastId });
      };
      reader.readAsDataURL(compressed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Image compression failed";
      toast.error(msg, { id: toastId });
      input.value = "";
    }
  };

  const validate = (): string | null => {
    if (!form.name.trim()) return "Token name is required";
    if (!form.ticker.trim()) return "Ticker is required";
    if (form.ticker.length > 10) return "Ticker must be 10 characters or less";
    return null;
  };

  const handleLaunch = async () => {
    if (isLaunching) return;
    if (!connected || !publicKey || !program) {
      toast.error("Connect your wallet first");
      return;
    }
    if (!walletCanLaunch(publicKey.toBase58())) {
      toast.error("This wallet is not on the launch waitlist");
      return;
    }
    if (!platformReady) {
      toast.error("Platform not initialized. Click Initialize Platform first.");
      return;
    }
    const err = validate();
    if (err) { toast.error(err); return; }
    const twitterHandle = xHandle(form.twitter);
    const websiteUrl = websiteHref(form.website);
    if (form.twitter.trim() && !twitterHandle) {
      toast.error("X needs a handle or an x.com profile link");
      return;
    }
    if (form.website.trim() && !websiteUrl) {
      toast.error("Website needs a link or a domain");
      return;
    }

    setIsLaunching(true);
    setLaunchStep("launching");
    let mintPubkey: PublicKey | null = null;
    /** Hoisted for outer `catch` recovery when the tx lands but a later step throws. */
    let metadataUri = "";
    let imageUrl = "";
    let feeRecipientForPersist: PublicKey | null = null;
    let openingBuyPreview: BondingBuyIxPreview | null = null;
    let launchSignature: string | undefined;

    const persistLaunchedTokenToApi = async (
      mintPk: PublicKey,
      recipient: PublicKey,
      metaUri: string,
      imgUrl: string
    ) => {
      // String — 1B * 1e9 exceeds Number.MAX_SAFE_INTEGER.
      const totalSupplyRaw = `${FIXED_SUPPLY}000000000`;
      const persistPayload = {
        mint: mintPk.toBase58(),
        creator: publicKey!.toBase58(),
        creator_fee_recipient: recipient.toBase58(),
        name: form.name.trim(),
        symbol: form.ticker.trim(),
        uri: metaUri || null,
        image_url: imgUrl || null,
        description: form.description.trim(),
        about: form.description.trim(),
        twitter: twitterHandle,
        telegram: form.telegram.trim() || null,
        website: websiteUrl,
        phase: "bonding" as const,
        total_supply: totalSupplyRaw,
      };
      console.log("[tales.fun] FRONTEND token persist payload:", JSON.stringify(persistPayload));
      console.log("[tales.fun] FRONTEND ABOUT TO POST /api/tokens");
      try {
        const persistRes = await fetch("/api/tokens", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(persistPayload),
        });
        const persistJson = await persistRes.json().catch(() => ({}));
        console.log("[tales.fun] FRONTEND token persist response:", persistRes.status, persistJson);
        if (!persistRes.ok) {
          toast.error(
            typeof (persistJson as { error?: string }).error === "string"
              ? `Could not save token to database: ${(persistJson as { error: string }).error.slice(0, 80)}`
              : "Could not save token to database. Trades may fail until this is fixed."
          );
        }
      } catch (e) {
        console.error("[tales.fun] FRONTEND token persist request failed:", e);
        toast.error("Could not reach server to save token metadata");
      }
    };

    const finishSuccess = async (
      mint: PublicKey,
      opts?: {
        alreadyConfirmed?: boolean;
        openingBuy?: BondingBuyIxPreview | null;
        signature?: string;
      }
    ) => {
      setLaunchStep("submitted");
      // After a polled tx confirm, skip the slow re-fetch loop — index + navigate ASAP.
      if (!opts?.alreadyConfirmed) {
        const exists = await confirmTokenStateExists(connection, mint, 4, 250);
        if (!exists) {
          toast.error(
            "Transaction may have succeeded but the token account was not found yet. Check the explorer or try again in a moment."
          );
          return;
        }
      }
      if (opts?.openingBuy && opts.signature && publicKey) {
        await persistLaunchpadTrade({
          mint: mint.toBase58(),
          signature: opts.signature,
          side: "buy",
          sol_amount_raw: opts.openingBuy.sol_amount_raw,
          token_amount_raw: opts.openingBuy.token_amount_raw,
          timestamp: new Date().toISOString(),
          wallet: publicKey.toBase58(),
          price_sol: opts.openingBuy.price_sol,
          source: "bonding",
        });
        toast.success(
          `Launched with ${opts.openingBuy.amountUi} SOL opening buy`
        );
      } else {
        toast.success("Token launched");
      }
      router.push(`/token/${mint.toBase58()}`);
    };

    try {
      // 1. Upload metadata JSON to Pinata (image optional)
      {
        console.log("[tales.fun] Uploading metadata to Pinata...");
        const uploadData = new FormData();
        uploadData.append("name", form.name);
        uploadData.append("symbol", form.ticker);
        uploadData.append("description", form.description);
        if (form.image) uploadData.append("image", form.image);
        if (twitterHandle) uploadData.append("twitter", twitterHandle);
        if (form.telegram) uploadData.append("telegram", form.telegram);
        if (websiteUrl) uploadData.append("website", websiteUrl);

        const uploadRes = await fetch("/api/upload", { method: "POST", body: uploadData });
        if (!uploadRes.ok) {
          const errBody = await uploadRes.json().catch(() => ({}));
          const detail =
            typeof errBody.details === "string"
              ? errBody.details
              : typeof errBody.error === "string"
                ? errBody.error
                : "Upload failed";
          throw new Error(detail);
        }
        const uploadJson = (await uploadRes.json()) as {
          uri?: string;
          imageUri?: string | null;
        };
        metadataUri = uploadJson.uri ?? "";
        imageUrl = uploadJson.imageUri ?? "";
        console.log("[tales.fun] Metadata URI:", metadataUri);
      }

      // 2. Generate mint keypair and derive all PDAs
      const mintKeypair = Keypair.generate();
      const mint = mintKeypair.publicKey;
      mintPubkey = mint;

      const [tokenStatePDA] = getTokenStatePDA(mint);
      const [mintAuthorityPDA] = getMintAuthorityPDA(mint);
      const [solVaultPDA] = getSolVaultPDA(mint);
      const [platformPDA] = getPlatformPDA();
      const metadataPDA = getMetadataPDA(mint);
      // ATA owned by sol_vault PDA (allowOwnerOffCurve = true because sol_vault is a PDA)
      const tokenVaultATA = getAssociatedTokenAddressSync(mint, solVaultPDA, true);

      console.log("[tales.fun] === createToken accounts ===");
      console.log("[tales.fun]   creator        :", publicKey.toBase58());
      console.log("[tales.fun]   mint            :", mint.toBase58());
      console.log("[tales.fun]   token_state PDA :", tokenStatePDA.toBase58());
      console.log("[tales.fun]   mint_authority  :", mintAuthorityPDA.toBase58());
      console.log("[tales.fun]   sol_vault PDA   :", solVaultPDA.toBase58());
      console.log("[tales.fun]   token_vault ATA :", tokenVaultATA.toBase58());
      console.log("[tales.fun]   metadata PDA    :", metadataPDA.toBase58());
      console.log("[tales.fun]   platform PDA    :", platformPDA.toBase58());

      // 3. Determine fee recipient
      let feeRecipient = publicKey;
      if (form.creatorFeeRecipient) {
        try { feeRecipient = new PublicKey(form.creatorFeeRecipient); }
        catch {
          toast.error("Invalid fee recipient address");
          return;
        }
      }
      feeRecipientForPersist = feeRecipient;

      // 4. createToken — send + confirm via HTTP polling (avoid WS-only confirmTransaction timeouts)
      const provider = program.provider as AnchorProvider;
      const preflightCommitment =
        provider.opts.preflightCommitment ?? ("confirmed" as const);

      console.log("[create] build createToken transaction");
      const tx = await program.methods
        .createToken({
          name: form.name,
          symbol: form.ticker,
          uri: metadataUri,
          creatorFeeRecipient: feeRecipient,
        })
        .accountsPartial({
          mint,
          mintAuthority: mintAuthorityPDA,
          solVault: solVaultPDA,
          tokenVault: tokenVaultATA,
          tokenState: tokenStatePDA,
          metadata: metadataPDA,
          platform: platformPDA,
          creator: publicKey,
        })
        .signers([mintKeypair])
        .transaction();

      // Opening / dev buy in the SAME tx as create — creator is first buyer, one approve.
      const openingRaw = openingBuySol.trim();
      const openingAmountUi = openingRaw ? Number(openingRaw) : 0;
      if (Number.isFinite(openingAmountUi) && openingAmountUi > 0) {
        if (openingAmountUi >= GRADUATION_SOL) {
          toast(
            `Opening buy is ≥ ${GRADUATION_SOL} SOL — this will graduate in the launch tx.`,
            { icon: "⚠️" }
          );
        }
        console.log("[create] bundling opening buy", openingAmountUi, "SOL");
        const built = await buildOpeningBuyInstruction({
          program,
          mint,
          user: publicKey,
          amountUi: openingAmountUi,
        });
        tx.add(built.ix);
        openingBuyPreview = built.preview;
      }

      // Flat 0.002 SOL launch fee → treasury, same signature as createToken.
      const launchFee = buildLaunchFeeTransferIx(publicKey);
      tx.add(launchFee.ix);
      console.log("[create] launch fee", {
        feeSol: launchFee.feeSol,
        treasury: launchFee.treasury.toBase58(),
      });

      tx.feePayer = publicKey;
      const { blockhash } = await connection.getLatestBlockhash(preflightCommitment);
      tx.recentBlockhash = blockhash;
      tx.partialSign(mintKeypair);

      // Fail fast if create + buy + fee overflows a legacy tx (rare but loud).
      try {
        const sizeProbe = tx.serialize({
          requireAllSignatures: false,
          verifySignatures: false,
        });
        if (sizeProbe.length > 1232) {
          throw new Error(
            `Launch tx too large (${sizeProbe.length} bytes). Try a smaller opening buy or launch without it.`
          );
        }
      } catch (sizeErr) {
        if (
          sizeErr instanceof Error &&
          sizeErr.message.startsWith("Launch tx too large")
        ) {
          throw sizeErr;
        }
        // serialize can throw on missing sigs even with requireAllSignatures:false in some paths
        console.warn("[create] tx size probe skipped", sizeErr);
      }

      console.log(
        "[create] wallet signing createToken" +
          (openingBuyPreview ? "+openingBuy" : "") +
          "…"
      );
      const signedTx = await provider.wallet.signTransaction(tx);
      const sigPreview = signatureFromSignedLegacyTransaction(signedTx);
      launchSignature = sigPreview ?? undefined;
      console.log("[create] wallet signed; tx signature", sigPreview ?? "(none)");

      const raw = signedTx.serialize();
      console.log("[create] broadcast + confirm: polling signature status (not websocket-only)");

      let createSig: string;
      try {
        createSig = await sendRawTransactionWithPollingConfirm(
          connection,
          raw,
          signedTx
        );
        launchSignature = createSig;
      } catch (sendPollErr) {
        console.warn("[create] send/poll path error", sendPollErr);
        if (mintPubkey && isTransientConfirmationFailure(sendPollErr)) {
          console.log(
            "[create] fallback: possible flaky confirmation — verifying token_state for mint",
            mintPubkey.toBase58()
          );
          const exists = await confirmTokenStateExists(
            connection,
            mintPubkey,
            90,
            500
          );
          if (exists) {
            console.log(
              "[create] final decision: SUCCESS (token_state found after transient error)"
            );
            await persistLaunchedTokenToApi(
              mintPubkey,
              feeRecipient,
              metadataUri,
              imageUrl
            );
            await finishSuccess(mintPubkey, {
              openingBuy: openingBuyPreview,
              signature: launchSignature,
            });
            return;
          }
          console.warn(
            "[create] final decision: FAILURE (token_state missing after fallback wait)"
          );
        }
        throw sendPollErr;
      }

      console.log("[create] final decision: SUCCESS (polled confirmation)", createSig);

      // Persist + navigate in parallel so the token lands in Supabase while the UI routes.
      const persistPromise = persistLaunchedTokenToApi(
        mint,
        feeRecipient,
        metadataUri,
        imageUrl
      );
      await Promise.all([
        persistPromise,
        finishSuccess(mint, {
          alreadyConfirmed: true,
          openingBuy: openingBuyPreview,
          signature: createSig,
        }),
      ]);
    } catch (error) {
      console.error("[tales.fun] Launch failed:", error);
      if (
        error !== null &&
        typeof error === "object" &&
        "getLogs" in error &&
        typeof (error as { getLogs: unknown }).getLogs === "function"
      ) {
        try {
          const logs = await (error as { getLogs: () => Promise<string[] | null> }).getLogs();
          console.error("[tales.fun] Launch logs:", logs);
        } catch {
          // getLogs itself failed — ignore
        }
      }

      if (
        mintPubkey &&
        feeRecipientForPersist &&
        isTransientConfirmationFailure(error)
      ) {
        console.log(
          "[create] outer catch: transient RPC/confirm noise — verifying token_state"
        );
        const exists = await confirmTokenStateExists(
          connection,
          mintPubkey,
          50,
          400
        );
        if (exists) {
          console.log(
            "[create] final decision: SUCCESS (token_state found in outer catch)"
          );
          try {
            await persistLaunchedTokenToApi(
              mintPubkey,
              feeRecipientForPersist,
              metadataUri,
              imageUrl
            );
          } catch (persistErr) {
            console.warn("[create] persist after recovery failed (non-fatal)", persistErr);
          }
          await finishSuccess(mintPubkey, {
            openingBuy: openingBuyPreview,
            signature: launchSignature,
          });
          return;
        }
      }

      const display = getErrorMessage(error);
      const shortened = display.length > 120 ? display.slice(0, 120) + "..." : display;
      toast.error(shortened);
    } finally {
      setIsLaunching(false);
      setLaunchStep("idle");
    }
  };

  const fieldClass =
    "w-full rounded-xl border border-white/[0.08] bg-white/[0.04] px-3 py-2.5 text-base text-white placeholder:text-white/30 transition-colors focus:border-white/20 focus:bg-white/[0.05] focus:outline-none sm:text-[14px]";
  const labelClass = "mb-1.5 block text-[12px] font-medium text-white/45";

  return (
    <div data-tales-page className="min-h-screen bg-[#0a0a0a]">
      <div className="mx-auto max-w-6xl px-4 pb-16 pt-10 sm:px-6 md:px-8">
        <div className="mb-10 max-w-xl">
          <h1 className="text-[1.75rem] font-semibold tracking-[-0.03em] text-white sm:text-[2rem]">
            Launch a token
          </h1>
          <p className="mt-2 text-[14px] leading-relaxed text-white/40">
            Name, ticker, and image are permanent after launch.
          </p>
        </div>

        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)] lg:items-start">
          <div className="space-y-5">
            <div>
              <label className={labelClass}>Image</label>
              <div
                onClick={() => fileInputRef.current?.click()}
                className={cn(
                  "cursor-pointer rounded-xl border border-dashed p-5 text-center transition-colors",
                  form.imagePreview
                    ? "border-white/20 bg-white/[0.04]"
                    : "border-white/[0.12] hover:border-white/25 hover:bg-white/[0.03]"
                )}
              >
                {form.imagePreview ? (
                  <div className="flex items-center justify-center gap-3">
                    <div className="relative h-14 w-14 overflow-hidden rounded-xl">
                      <Image
                        src={form.imagePreview}
                        alt="preview"
                        fill
                        className="object-cover"
                      />
                    </div>
                    <div className="text-left">
                      <p className="text-sm font-medium text-white/80">
                        {form.image?.name}
                      </p>
                      <p className="text-[11px] text-white/35">Click to change</p>
                    </div>
                  </div>
                ) : (
                  <div>
                    <Upload size={20} className="mx-auto mb-1.5 text-white/30" />
                    <p className="text-sm text-white/55">
                      Select image or drag and drop
                    </p>
                  </div>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept={IMAGE_FILE_ACCEPT}
                onChange={handleImageUpload}
                className="hidden"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Name</label>
                <input
                  type="text"
                  value={form.name}
                  onChange={e => set("name", e.target.value)}
                  placeholder="Name your token"
                  className={fieldClass}
                />
              </div>
              <div>
                <label className={labelClass}>Ticker</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-medium text-white/30">
                    $
                  </span>
                  <input
                    type="text"
                    value={form.ticker}
                    onChange={e =>
                      set(
                        "ticker",
                        e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "")
                      )
                    }
                    placeholder="TICKER"
                    maxLength={10}
                    className={cn(fieldClass, "pl-7 font-medium")}
                  />
                </div>
              </div>
            </div>

            <div>
              <label className={labelClass}>Description</label>
              <textarea
                value={form.description}
                onChange={e => set("description", e.target.value)}
                placeholder="Optional short description"
                rows={3}
                maxLength={500}
                className={cn(fieldClass, "resize-none")}
              />
            </div>

            <div className="space-y-3">
              <label className={labelClass}>Socials</label>
              {[
                { key: "website" as const, icon: Globe, placeholder: "Website URL" },
                { key: "twitter" as const, icon: Bird, placeholder: "X / Twitter" },
                { key: "telegram" as const, icon: Send, placeholder: "Telegram" },
              ].map(({ key, icon: Icon, placeholder }) => (
                <div key={key} className="relative">
                  <Icon
                    size={14}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-white/35"
                  />
                  <input
                    type="text"
                    value={form[key]}
                    onChange={e => set(key, e.target.value)}
                    placeholder={placeholder}
                    className={cn(fieldClass, "pl-9")}
                  />
                </div>
              ))}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Curve fee</label>
                <div className="flex h-[42px] items-center rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-[14px] tabular-nums text-white/80">
                  {(TOTAL_FEE_BPS / 100).toFixed(1)}%
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-white/35">
                  Stays in the bonding curve as liquidity. No creator cut.
                </p>
              </div>
              <div>
                <label className={labelClass}>Opening buy (dev buy)</label>
                <div className="relative">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={openingBuySol}
                    onChange={e => setOpeningBuySol(e.target.value)}
                    placeholder="0"
                    className={cn(fieldClass, "pr-12")}
                    disabled={isLaunching}
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] font-medium text-white/35">
                    SOL
                  </span>
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-white/35">
                  Optional. Bundled in the launch tx so you are the first buyer.
                  {Number(openingBuySol) >= GRADUATION_SOL
                    ? ` ≥ ${GRADUATION_SOL} SOL graduates in that buy.`
                    : null}
                </p>
              </div>
            </div>

            {connected && !launchAllowed && (
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                <div className="flex items-center gap-2 text-xs font-semibold text-white/80">
                  <AlertCircle size={14} /> Launch waitlist
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-white/45">
                  Token launches are limited to a few wallets for now. This wallet
                  cannot create a token yet.
                </p>
              </div>
            )}

            {connected && launchAllowed && platformReady === false && (
              <div className="space-y-2 rounded-xl border border-amber-500/20 bg-amber-500/10 p-4">
                <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
                  <AlertCircle size={14} /> Platform not initialized
                </div>
                <p className="text-xs text-amber-200/80">
                  The on-chain platform account must be created once before any
                  tokens can launch.
                </p>
                <button
                  type="button"
                  onClick={handleInitializePlatform}
                  disabled={initializingPlatform}
                  className="w-full rounded-full bg-amber-400 py-2.5 text-sm font-semibold text-black transition-colors hover:bg-amber-300 disabled:opacity-50"
                >
                  {initializingPlatform ? "Initializing..." : "Initialize Platform"}
                </button>
              </div>
            )}

            {connected && launchAllowed ? (
              <button
                type="button"
                onClick={handleLaunch}
                disabled={isLaunching || platformReady === false}
                className="inline-flex h-11 w-full items-center justify-center rounded-full bg-white text-[13px] font-semibold text-[#0a0a0a] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isLaunching ? (
                  <span className="flex items-center justify-center gap-2">
                    <Zap size={14} className="animate-pulse" />
                    {launchStep === "submitted"
                      ? "Transaction submitted..."
                      : "Launching on Solana..."}
                  </span>
                ) : Number(openingBuySol) > 0 ? (
                  `Launch & buy ${Number(openingBuySol)} SOL`
                ) : (
                  "Launch token"
                )}
              </button>
            ) : (
              <div className="flex flex-col items-center gap-2 pt-1">
                <p className="text-xs text-white/40">Connect your wallet to launch</p>
                <WalletMultiButton />
              </div>
            )}

            <p className="text-[11px] leading-relaxed text-white/35">
              One signature: ~{" "}
              <span className="tabular-nums text-white/55">
                {(
                  LAUNCH_FEE_SOL +
                  CREATE_ACCOUNT_RENT_SOL +
                  (Number(openingBuySol) > 0 && Number.isFinite(Number(openingBuySol))
                    ? Number(openingBuySol)
                    : 0)
                ).toFixed(3)}{" "}
                SOL
              </span>{" "}
              ({LAUNCH_FEE_SOL.toFixed(3)} fee + ~{CREATE_ACCOUNT_RENT_SOL.toFixed(3)}{" "}
              rent
              {Number(openingBuySol) > 0 && Number.isFinite(Number(openingBuySol))
                ? ` + ${Number(openingBuySol)} SOL opening buy`
                : ""}
              ). Rent stays in the mint/vault accounts.
            </p>
          </div>

          <CoinPreview
            name={form.name}
            ticker={form.ticker}
            description={form.description}
            imagePreview={form.imagePreview}
            launchFeeSol={LAUNCH_FEE_SOL.toFixed(3)}
            accountRentSol={CREATE_ACCOUNT_RENT_SOL.toFixed(3)}
            creatorFeePct={0}
            curveFeePct={TOTAL_FEE_BPS / 100}
            swapFeePct={0.3}
          />
        </div>
      </div>
    </div>
  );
}
