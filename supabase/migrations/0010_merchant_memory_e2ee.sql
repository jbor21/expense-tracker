-- E2EE for merchant memory. 0008 stored learned merchant → category pairs with
-- the merchant name in clear text (merchant_memory.normalized_merchant), which
-- broke the "operator never sees merchants" promise. The whole map now lives in
-- ONE sealed blob per user — same shape as item_catalog — so the operator sees
-- neither the merchant names nor how many distinct merchants were learned (only
-- the ciphertext length and when it changed).
--
-- `rev` is an optimistic-concurrency counter: the client updates
-- `where rev = <rev it read>` and retries on a miss, so two devices learning at
-- once don't silently clobber each other's entries.

create table public.learned_merchants (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  payload_enc text not null,          -- sealed MerchantMemoryPayload
  rev integer not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.learned_merchants enable row level security;

create policy "own learned merchants" on public.learned_merchants for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Legacy plaintext table: read + delete only. No insert/update policy means a
-- stale cached PWA can no longer write merchant names in the clear; the new
-- client reads any leftover rows, folds them into the sealed blob, and deletes
-- them (lib/merchantMemory.ts migrateLegacyMerchantMemory, run from the
-- every-load migrateHistory sweep). Drop the table in a later migration once
-- every client has migrated (production had 0 rows when this shipped).
drop policy "own merchant memory" on public.merchant_memory;

create policy "read own legacy merchant memory" on public.merchant_memory
  for select using (user_id = auth.uid());

create policy "delete own legacy merchant memory" on public.merchant_memory
  for delete using (user_id = auth.uid());
