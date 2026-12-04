"use client";

import { io, type Socket } from "socket.io-client";
import type { CandleOHLC } from "@/lib/candles";
import { programSpotCandle, type QuoteCandle } from "@/lib/duskQuoteCandles";

const WSOL = "So11111111111111111111111111111111111111112";
const RESOLUTIONS = new Set(["60", "300", "900", "3600", "14400", "86400"]);

type Side = "base" | "quote";

type FramePacket = {
  id?: string;
  data?: string;
};

type Listener = (candles: CandleOHLC[]) => void;

type Entry = {
  id: string;
  market: string;
  mint: string;
  resolution: string;
  side: Side;
  flipped: boolean;
  listeners: Set<Listener>;
};

const entries = new Map<string, Entry>();
let socket: Socket | null = null;
let wired = false;

function socketHost(): string {
  const configured = process.env.NEXT_PUBLIC_DUSK_CHART_URL?.trim();
  if (!configured) return "https://api.dusk.omnipair.fi";
  try {
    return new URL(configured).origin;
  } catch {
    return "https://api.dusk.omnipair.fi";
  }
}

function entryKey(market: string, resolution: string): string {
  return `${market}|${resolution}`;
}

function subscriptionId(market: string, resolution: string, side: Side): string {
  const tail = market.replace(/[^A-Za-z0-9]/g, "").slice(-20);
  return `c${resolution}${side === "quote" ? "q" : "b"}${tail}`.slice(0, 64);
}

function historyFromFrame(raw: string): {
  candles?: QuoteCandle[];
  binding?: { baseMint?: string; quoteMint?: string };
} | null {
  let envelope: {
    data?: {
      payload?: {
        candles?: QuoteCandle[];
        history?: { candles?: QuoteCandle[]; binding?: { baseMint?: string; quoteMint?: string } };
        binding?: { baseMint?: string; quoteMint?: string };
      };
    };
  };
  try {
    envelope = JSON.parse(raw) as typeof envelope;
  } catch {
    return null;
  }
  const payload = envelope.data?.payload;
  if (!payload) return null;
  if (Array.isArray(payload.candles)) return payload;
  if (payload.history && Array.isArray(payload.history.candles)) return payload.history;
  return null;
}

function candlesFromFrame(raw: string): CandleOHLC[] | null {
  const history = historyFromFrame(raw);
  if (!history?.candles) return null;
  const out: CandleOHLC[] = [];
  for (const row of history.candles) {
    const candle = programSpotCandle(row);
    if (candle) out.push(candle);
  }
  out.sort((a, b) => a.time - b.time);
  return out.length ? out : null;
}

function emitSubscribe(entry: Entry) {
  const current = socket;
  if (!current?.connected) return;
  current.timeout(4000).emit("dusk:subscribe", {
    id: entry.id,
    channel: "payload",
    selection: {
      kind: "candles",
      market: entry.market,
      side: entry.side,
      resolutionSeconds: entry.resolution,
    },
  });
}

function emitUnsubscribe(id: string) {
  const current = socket;
  if (!current?.connected) return;
  current.emit("dusk:unsubscribe", id);
}

function applyFrame(packet: FramePacket) {
  if (!packet.id) return;
  const entry = [...entries.values()].find((row) => row.id === packet.id);
  if (!entry || typeof packet.data !== "string") return;
  const history = historyFromFrame(packet.data);
  if (
    history?.binding &&
    !entry.flipped &&
    entry.side === "base" &&
    history.binding.baseMint === WSOL &&
    history.binding.quoteMint === entry.mint
  ) {
    const previous = entry.id;
    entry.flipped = true;
    entry.side = "quote";
    entry.id = subscriptionId(entry.market, entry.resolution, "quote");
    emitUnsubscribe(previous);
    emitSubscribe(entry);
    return;
  }
  const candles = candlesFromFrame(packet.data);
  if (!candles) return;
  for (const listener of entry.listeners) listener(candles);
}

function getSocket(): Socket {
  if (!socket) {
    socket = io(socketHost(), {
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30_000,
    });
  }
  if (!wired) {
    wired = true;
    socket.on("connect", () => {
      for (const entry of entries.values()) emitSubscribe(entry);
    });
    socket.on("dusk:frame", (packet: FramePacket, ack?: () => void) => {
      if (typeof ack === "function") ack();
      applyFrame(packet);
    });
  }
  return socket;
}

/** One shared Socket.IO connection for every graduated chart in this tab. */
export function subscribeDuskCandles(opts: {
  market: string;
  mint: string;
  resolutionSeconds: string;
  onCandles: Listener;
}): () => void {
  const resolution = RESOLUTIONS.has(opts.resolutionSeconds) ? opts.resolutionSeconds : "300";
  const key = entryKey(opts.market, resolution);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      id: subscriptionId(opts.market, resolution, "base"),
      market: opts.market,
      mint: opts.mint,
      resolution,
      side: "base",
      flipped: false,
      listeners: new Set(),
    };
    entries.set(key, entry);
  }
  entry.listeners.add(opts.onCandles);
  const current = getSocket();
  if (current.connected) emitSubscribe(entry);

  return () => {
    const live = entries.get(key);
    if (!live) return;
    live.listeners.delete(opts.onCandles);
    if (live.listeners.size > 0) return;
    entries.delete(key);
    emitUnsubscribe(live.id);
  };
}
