import { supabase } from './supabase';
import { loadKeys } from './keys';
import { normalizeMerchant } from './categorizer';
import { open, seal } from '../../../Worker/src/crypto';

// Learned merchant → category map, end-to-end encrypted.
//
// The whole map is ONE sealed blob per user (`learned_merchants.payload_enc`),
// not a row per merchant: the operator sees neither merchant names nor how many
// were learned. The map is small and always needed whole (matching runs
// client-side after transactions are decrypted), so one blob costs nothing.
// A keyed hash per row was the alternative, but it still leaks the merchant
// count and which charges share a merchant, and adds a second key to manage.

export interface MerchantMemoryPayload {
  v: 1;
  /** normalizeMerchant(raw) → learned category. */
  merchants: Record<string, { categoryId: string }>;
}

export const EMPTY_MEMORY: MerchantMemoryPayload = { v: 1, merchants: {} };

// ---------------------------------------------------------------------------
// Pure helpers (no I/O) — all return a new payload, never mutate the input.

export function withLearned(
  memory: MerchantMemoryPayload,
  merchantRaw: string,
  categoryId: string,
): MerchantMemoryPayload {
  const key = normalizeMerchant(merchantRaw);
  if (!key || !categoryId) return memory;
  return { ...memory, merchants: { ...memory.merchants, [key]: { categoryId } } };
}

export function withCategory(
  memory: MerchantMemoryPayload,
  key: string,
  categoryId: string,
): MerchantMemoryPayload {
  if (!(key in memory.merchants) || !categoryId) return memory;
  return { ...memory, merchants: { ...memory.merchants, [key]: { categoryId } } };
}

export function withoutMerchant(memory: MerchantMemoryPayload, key: string): MerchantMemoryPayload {
  if (!(key in memory.merchants)) return memory;
  const merchants = { ...memory.merchants };
  delete merchants[key];
  return { ...memory, merchants };
}

export interface LegacyMemoryRow {
  id: string;
  normalized_merchant: string;
  category_id: string;
}

/** Fold legacy plaintext rows in. Entries already in the sealed map win — they're newer. */
export function mergeLegacy(memory: MerchantMemoryPayload, rows: LegacyMemoryRow[]): MerchantMemoryPayload {
  const merchants = { ...memory.merchants };
  let added = false;
  for (const row of rows) {
    const key = normalizeMerchant(row.normalized_merchant ?? '');
    if (!key || !row.category_id || key in merchants) continue;
    merchants[key] = { categoryId: row.category_id };
    added = true;
  }
  return added ? { ...memory, merchants } : memory;
}

export function toMap(memory: MerchantMemoryPayload): Map<string, string> {
  return new Map(Object.entries(memory.merchants).map(([k, e]) => [k, e.categoryId]));
}

export function sortedEntries(memory: MerchantMemoryPayload): { merchant: string; categoryId: string }[] {
  return Object.entries(memory.merchants)
    .map(([merchant, e]) => ({ merchant, categoryId: e.categoryId }))
    .sort((a, b) => a.merchant.localeCompare(b.merchant));
}

type TxRow = { id: string; merchant_raw?: string; category_id: string | null };

/** Category patches for uncategorized rows whose merchant was learned. */
export function matchLearnedCategories(
  rows: TxRow[],
  memory: Map<string, string>,
): { id: string; category_id: string }[] {
  const patches: { id: string; category_id: string }[] = [];
  for (const row of rows) {
    if (row.category_id || !row.merchant_raw?.trim()) continue;
    const categoryId = memory.get(normalizeMerchant(row.merchant_raw));
    if (categoryId) patches.push({ id: row.id, category_id: categoryId });
  }
  return patches;
}

export function isAutoCategorized(
  merchantRaw: string | undefined,
  categoryId: string | null | undefined,
  memory: Map<string, string>,
): boolean {
  if (!merchantRaw || !categoryId) return false;
  return memory.get(normalizeMerchant(merchantRaw)) === categoryId;
}

// ---------------------------------------------------------------------------
// Storage. Merchant names only ever leave this module inside `seal(...)`.

const TABLE = 'learned_merchants';
const MAX_ATTEMPTS = 4;

interface Loaded {
  memory: MerchantMemoryPayload;
  /** null = no row yet. */
  rev: number | null;
}

async function currentUserId(): Promise<string> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('Not signed in');
  return user.id;
}

/** Throws on read/decrypt failure so a caller never overwrites a blob it couldn't open. */
async function loadSealed(): Promise<Loaded> {
  const { data, error } = await supabase.from(TABLE).select('payload_enc, rev').maybeSingle();
  if (error) throw error;
  if (!data) return { memory: EMPTY_MEMORY, rev: null };
  const keys = loadKeys();
  if (!keys) throw new Error('No keys');
  const memory = await open<MerchantMemoryPayload>(keys.privateKey, data.payload_enc);
  if (memory?.v !== 1 || typeof memory.merchants !== 'object' || memory.merchants === null) {
    throw new Error('Unsupported merchant memory version');
  }
  return { memory, rev: data.rev };
}

export async function loadMerchantMemory(): Promise<MerchantMemoryPayload> {
  return (await loadSealed()).memory;
}

/**
 * Read → apply `fn` → compare-and-swap write on `rev`, retrying when another
 * device wrote in between. Returns the payload that was stored.
 */
export async function mutateMerchantMemory(
  fn: (m: MerchantMemoryPayload) => MerchantMemoryPayload,
): Promise<MerchantMemoryPayload> {
  const keys = loadKeys();
  if (!keys) throw new Error('No keys to seal merchant memory');
  const userId = await currentUserId();

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { memory, rev } = await loadSealed();
    const next = fn(memory);
    if (next === memory) return memory; // no-op: skip the write
    const payload_enc = await seal(keys.publicKeyB64, next);
    const updated_at = new Date().toISOString();

    if (rev === null) {
      const { error } = await supabase.from(TABLE).insert({ user_id: userId, payload_enc, rev: 1, updated_at });
      if (!error) return next;
      if (error.code !== '23505') throw error; // 23505 = another device created it first
    } else {
      const { data, error } = await supabase
        .from(TABLE)
        .update({ payload_enc, rev: rev + 1, updated_at })
        .eq('user_id', userId)
        .eq('rev', rev)
        .select('rev');
      if (error) throw error;
      if (data && data.length > 0) return next;
    }
  }
  throw new Error('Merchant memory changed too often concurrently; try again');
}

/** For read paths: never blocks a page on memory — an unreadable blob is treated as empty. */
export async function fetchMerchantMemoryMap(): Promise<Map<string, string>> {
  try {
    return toMap(await loadMerchantMemory());
  } catch {
    return new Map();
  }
}

/** Persist or update learned category for this merchant (future charges). */
export async function learnMerchantCategory(merchantRaw: string, categoryId: string): Promise<void> {
  if (!normalizeMerchant(merchantRaw) || !categoryId) return;
  await mutateMerchantMemory(m => withLearned(m, merchantRaw, categoryId));
}

export async function forgetMerchantMemory(key: string): Promise<void> {
  await mutateMerchantMemory(m => withoutMerchant(m, key));
}

export async function updateMemoryCategory(key: string, categoryId: string): Promise<void> {
  await mutateMerchantMemory(m => withCategory(m, key, categoryId));
}

/** Set category_id on uncategorized rows when memory matches (client-side, post-decrypt). */
export async function applyLearnedCategories<T extends TxRow>(rows: T[]): Promise<T[]> {
  if (!rows.some(r => !r.category_id && r.merchant_raw?.trim())) return rows;

  const memory = await fetchMerchantMemoryMap();
  if (memory.size === 0) return rows;

  const patches = matchLearnedCategories(rows, memory);
  if (patches.length === 0) return rows;

  await Promise.all(
    patches.map(p => supabase.from('transactions').update({ category_id: p.category_id }).eq('id', p.id)),
  );

  const byId = new Map(patches.map(p => [p.id, p.category_id]));
  return rows.map(r => (byId.has(r.id) ? { ...r, category_id: byId.get(r.id)! } : r));
}

/**
 * Move rows from the 0008 plaintext `merchant_memory` table into the sealed
 * blob, then delete them. Idempotent; safe on every app load. Deletes only
 * after the sealed write succeeds, so a failure leaves the legacy rows in place
 * for the next sweep. Returns how many legacy rows were migrated.
 */
export async function migrateLegacyMerchantMemory(): Promise<number> {
  const { data, error } = await supabase
    .from('merchant_memory')
    .select('id, normalized_merchant, category_id');
  // Table gone (dropped after everyone migrated) or unreadable: nothing to do.
  if (error || !data || data.length === 0) return 0;

  const rows = data as LegacyMemoryRow[];
  await mutateMerchantMemory(m => mergeLegacy(m, rows));

  const { error: delError } = await supabase.from('merchant_memory').delete().in('id', rows.map(r => r.id));
  if (delError) throw delError;
  return rows.length;
}
