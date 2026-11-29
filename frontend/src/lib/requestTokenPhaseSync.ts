/** Fire-and-forget: align Supabase `tokens.phase` with on-chain state (server verifies RPC). */
export function requestTokenPhaseSync(mint: string): void {
  void fetch(`/api/tokens/${encodeURIComponent(mint)}/sync-phase`, {
    method: "POST",
  }).catch((err) => {
    console.warn("[sync-phase] request failed", mint.slice(0, 8), err);
  });
}

/** Fire-and-forget: persist post-graduation supply + burn metadata. */
export function requestTokenGraduationSync(
  mint: string,
  options?: { bootstrapSignature?: string | null }
): void {
  void fetch(`/api/tokens/${encodeURIComponent(mint)}/sync-graduation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bootstrapSignature: options?.bootstrapSignature ?? null,
    }),
  }).catch((err) => {
    console.warn("[sync-graduation] request failed", mint.slice(0, 8), err);
  });
}
