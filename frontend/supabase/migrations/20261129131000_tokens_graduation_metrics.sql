-- Persist post-graduation supply / burn metadata so UI + analytics do not need
-- repeated RPC math on every page load.

alter table public.tokens
  add column if not exists bootstrap_signature text,
  add column if not exists graduation_synced_at timestamptz,
  add column if not exists pre_graduation_supply_raw numeric,
  add column if not exists post_graduation_supply_raw numeric,
  add column if not exists tokens_burned_raw numeric;

create index if not exists idx_tokens_graduation_synced_at
  on public.tokens (graduation_synced_at desc);
