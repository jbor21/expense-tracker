import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { open, seal, deriveKeypair } from '../../../Worker/src/crypto';
import { newRecovery, storeEntropy, loadKeys } from './keys';
import {
  EMPTY_MEMORY,
  applyLearnedCategories,
  fetchMerchantMemoryMap,
  forgetMerchantMemory,
  learnMerchantCategory,
  loadMerchantMemory,
  matchLearnedCategories,
  mergeLegacy,
  migrateLegacyMerchantMemory,
  sortedEntries,
  toMap,
  updateMemoryCategory,
  withCategory,
  withLearned,
  withoutMerchant,
} from './merchantMemory';
import type { MerchantMemoryPayload } from './merchantMemory';

// ---------------------------------------------------------------------------
// In-memory stand-in for the supabase-js query builder: just the chains
// merchantMemory.ts uses, plus a write log and a hook to simulate another
// device writing between our read and our write.

type Row = Record<string, any>;
type Write = { table: string; op: 'insert' | 'update' | 'delete'; values?: Row };

const fake = vi.hoisted(() => {
  const state = {
    userId: 'user-1',
    tables: {} as Record<string, Row[] | undefined>,
    writes: [] as Write[],
    beforeWrite: null as null | ((w: Write) => void | Promise<void>),
    failWrites: new Set<string>(),
  };

  class Query {
    private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    private values?: Row;
    private filters: ((r: Row) => boolean)[] = [];
    private single = false;
    private table: string;
    constructor(table: string) { this.table = table; }
    select() { return this; }
    insert(v: Row) { this.op = 'insert'; this.values = v; return this; }
    update(v: Row) { this.op = 'update'; this.values = v; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(col: string, val: unknown) { this.filters.push(r => r[col] === val); return this; }
    in(col: string, vals: unknown[]) { this.filters.push(r => vals.includes(r[col])); return this; }
    maybeSingle() { this.single = true; return this; }
    then<A, B>(ok: (v: any) => A, bad?: (e: unknown) => B) { return this.exec().then(ok, bad); }

    private async exec(): Promise<{ data: any; error: any }> {
      const rows = state.tables[this.table];
      if (!rows) return { data: null, error: { code: '42P01', message: `relation ${this.table} does not exist` } };
      if (this.op !== 'select') {
        const w: Write = { table: this.table, op: this.op, values: this.values };
        if (state.beforeWrite) await state.beforeWrite(w);
        if (state.failWrites.has(this.table)) return { data: null, error: { code: 'XX000', message: 'boom' } };
        state.writes.push(w);
      }
      const hit = rows.filter(r => this.filters.every(f => f(r)));
      switch (this.op) {
        case 'select':
          return { data: this.single ? (hit[0] ?? null) : hit.map(r => ({ ...r })), error: null };
        case 'insert':
          if (this.table === 'learned_merchants' && rows.some(r => r.user_id === this.values!.user_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          rows.push({ ...this.values });
          return { data: null, error: null };
        case 'update':
          for (const r of hit) Object.assign(r, this.values);
          return { data: hit.map(r => ({ ...r })), error: null };
        case 'delete':
          state.tables[this.table] = rows.filter(r => !hit.includes(r));
          return { data: null, error: null };
      }
    }
  }

  const supabase = {
    from: (t: string) => new Query(t),
    auth: { getUser: async () => ({ data: { user: { id: state.userId } } }) },
  };
  return { state, supabase };
});

vi.mock('./supabase', () => ({ supabase: fake.supabase }));

const { state } = fake;

function sealedRow(): Row | undefined {
  return state.tables.learned_merchants?.[0];
}

async function openSealed(): Promise<MerchantMemoryPayload> {
  return open<MerchantMemoryPayload>(loadKeys()!.privateKey, sealedRow()!.payload_enc);
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  storeEntropy(newRecovery().entropy);
  state.tables = { learned_merchants: [], merchant_memory: [], transactions: [] };
  state.writes = [];
  state.beforeWrite = null;
  state.failWrites = new Set();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe('pure helpers', () => {
  it('withLearned keys by normalized merchant and ignores blanks', () => {
    const m = withLearned(EMPTY_MEMORY, 'SQ *Blue Bottle #123', 'cat-coffee');
    expect(m.merchants).toEqual({ 'BLUE BOTTLE': { categoryId: 'cat-coffee' } });
    expect(withLearned(m, '   ', 'cat-x')).toBe(m);
    expect(withLearned(m, 'Shop', '')).toBe(m);
    expect(EMPTY_MEMORY.merchants).toEqual({}); // input not mutated
  });

  it('withCategory only touches known merchants; withoutMerchant removes', () => {
    const m = withLearned(EMPTY_MEMORY, 'Chipotle', 'cat-food');
    expect(withCategory(m, 'CHIPOTLE', 'cat-dining').merchants.CHIPOTLE.categoryId).toBe('cat-dining');
    expect(withCategory(m, 'NOPE', 'cat-dining')).toBe(m);
    expect(withoutMerchant(m, 'CHIPOTLE').merchants).toEqual({});
    expect(withoutMerchant(m, 'NOPE')).toBe(m);
  });

  it('mergeLegacy keeps sealed entries over legacy ones and is a no-op when nothing is new', () => {
    const sealed = withLearned(EMPTY_MEMORY, 'Chipotle', 'cat-new');
    const merged = mergeLegacy(sealed, [
      { id: '1', normalized_merchant: 'CHIPOTLE', category_id: 'cat-old' },
      { id: '2', normalized_merchant: 'TARGET', category_id: 'cat-home' },
      { id: '3', normalized_merchant: '', category_id: 'cat-x' },
    ]);
    expect(merged.merchants).toEqual({
      CHIPOTLE: { categoryId: 'cat-new' },
      TARGET: { categoryId: 'cat-home' },
    });
    expect(mergeLegacy(merged, [{ id: '1', normalized_merchant: 'CHIPOTLE', category_id: 'cat-old' }])).toBe(merged);
  });

  it('matchLearnedCategories patches only uncategorized rows with a learned merchant', () => {
    const map = toMap(withLearned(EMPTY_MEMORY, 'Chipotle', 'cat-food'));
    const patches = matchLearnedCategories(
      [
        { id: 'a', merchant_raw: 'CHIPOTLE #42', category_id: null },
        { id: 'b', merchant_raw: 'Chipotle', category_id: 'cat-other' },
        { id: 'c', merchant_raw: 'Unknown', category_id: null },
        { id: 'd', merchant_raw: '  ', category_id: null },
      ],
      map,
    );
    expect(patches).toEqual([{ id: 'a', category_id: 'cat-food' }]);
  });

  it('sortedEntries orders by merchant', () => {
    let m = withLearned(EMPTY_MEMORY, 'Zara', 'c1');
    m = withLearned(m, 'Apple', 'c2');
    expect(sortedEntries(m).map(e => e.merchant)).toEqual(['APPLE', 'ZARA']);
  });
});

describe('sealed storage', () => {
  it('never sends a merchant name to the server in clear text', async () => {
    await learnMerchantCategory('Blue Bottle Coffee', 'cat-coffee');
    await learnMerchantCategory('Chipotle Mexican Grill', 'cat-food');

    expect(state.writes.length).toBeGreaterThan(0);
    const wire = JSON.stringify(state.writes).toUpperCase();
    expect(wire).not.toContain('BLUE BOTTLE');
    expect(wire).not.toContain('CHIPOTLE');
    expect(Object.keys(sealedRow()!).sort()).toEqual(['payload_enc', 'rev', 'updated_at', 'user_id']);
    expect(state.tables.merchant_memory).toEqual([]);
  });

  it('only the user key opens the blob, and it holds every learned merchant', async () => {
    await learnMerchantCategory('Blue Bottle Coffee', 'cat-coffee');
    await learnMerchantCategory('Chipotle', 'cat-food');

    expect(sealedRow()!.rev).toBe(2);
    expect((await openSealed()).merchants).toEqual({
      'BLUE BOTTLE COFFEE': { categoryId: 'cat-coffee' },
      CHIPOTLE: { categoryId: 'cat-food' },
    });

    const stranger = deriveKeypair(newRecovery().entropy);
    await expect(open(stranger.privateKey, sealedRow()!.payload_enc)).rejects.toThrow();
  });

  it('retries on a concurrent update instead of clobbering the other device', async () => {
    await learnMerchantCategory('Chipotle', 'cat-food');

    // Another device learns "Target" between our read and our write.
    let raced = false;
    state.beforeWrite = async w => {
      if (raced || w.table !== 'learned_merchants') return;
      raced = true;
      const other = withLearned(await openSealed(), 'Target', 'cat-home');
      Object.assign(sealedRow()!, {
        payload_enc: await seal(loadKeys()!.publicKeyB64, other),
        rev: sealedRow()!.rev + 1,
      });
    };
    await learnMerchantCategory('Blue Bottle', 'cat-coffee');

    expect(Object.keys((await openSealed()).merchants).sort()).toEqual(['BLUE BOTTLE', 'CHIPOTLE', 'TARGET']);
    expect(sealedRow()!.rev).toBe(3);
  });

  it('retries when another device creates the row first', async () => {
    let raced = false;
    state.beforeWrite = async w => {
      if (raced || w.op !== 'insert') return;
      raced = true;
      state.tables.learned_merchants!.push({
        user_id: 'user-1',
        payload_enc: await seal(loadKeys()!.publicKeyB64, withLearned(EMPTY_MEMORY, 'Target', 'cat-home')),
        rev: 1,
        updated_at: 'x',
      });
    };
    await learnMerchantCategory('Chipotle', 'cat-food');

    expect(state.tables.learned_merchants).toHaveLength(1);
    expect(Object.keys((await openSealed()).merchants).sort()).toEqual(['CHIPOTLE', 'TARGET']);
  });

  it('refuses to overwrite a blob it cannot open; read path degrades to empty', async () => {
    const stranger = deriveKeypair(newRecovery().entropy);
    const foreign = await seal(stranger.publicKeyB64, withLearned(EMPTY_MEMORY, 'Target', 'cat-home'));
    state.tables.learned_merchants = [{ user_id: 'user-1', payload_enc: foreign, rev: 7 }];

    expect((await fetchMerchantMemoryMap()).size).toBe(0);
    await expect(loadMerchantMemory()).rejects.toThrow();
    await expect(learnMerchantCategory('Chipotle', 'cat-food')).rejects.toThrow();
    expect(sealedRow()).toEqual({ user_id: 'user-1', payload_enc: foreign, rev: 7 });
  });

  it('updates and forgets entries by merchant key', async () => {
    await learnMerchantCategory('Chipotle', 'cat-food');
    await learnMerchantCategory('Target', 'cat-home');

    await updateMemoryCategory('CHIPOTLE', 'cat-dining');
    await forgetMerchantMemory('TARGET');

    expect((await loadMerchantMemory()).merchants).toEqual({ CHIPOTLE: { categoryId: 'cat-dining' } });
  });

  it('applyLearnedCategories writes only the category id back to transactions', async () => {
    await learnMerchantCategory('Chipotle', 'cat-food');
    state.tables.transactions = [{ id: 't1', category_id: null, payload_enc: 'sealed' }];
    state.writes = [];

    const out = await applyLearnedCategories([
      { id: 't1', merchant_raw: 'CHIPOTLE #9', category_id: null },
      { id: 't2', merchant_raw: 'Nowhere', category_id: null },
    ]);

    expect(out.map(r => r.category_id)).toEqual(['cat-food', null]);
    expect(state.tables.transactions[0].category_id).toBe('cat-food');
    expect(state.writes).toEqual([{ table: 'transactions', op: 'update', values: { category_id: 'cat-food' } }]);
  });
});

describe('legacy plaintext migration', () => {
  it('moves 0008 rows into the sealed blob, then deletes them', async () => {
    await learnMerchantCategory('Chipotle', 'cat-new');
    state.tables.merchant_memory = [
      { id: 'm1', user_id: 'user-1', normalized_merchant: 'CHIPOTLE', category_id: 'cat-old' },
      { id: 'm2', user_id: 'user-1', normalized_merchant: 'TARGET', category_id: 'cat-home' },
    ];

    expect(await migrateLegacyMerchantMemory()).toBe(2);

    expect(state.tables.merchant_memory).toEqual([]);
    expect((await openSealed()).merchants).toEqual({
      CHIPOTLE: { categoryId: 'cat-new' }, // sealed entry is newer and wins
      TARGET: { categoryId: 'cat-home' },
    });
    expect(await migrateLegacyMerchantMemory()).toBe(0); // idempotent
  });

  it('keeps legacy rows when the sealed write fails', async () => {
    state.tables.merchant_memory = [
      { id: 'm1', user_id: 'user-1', normalized_merchant: 'TARGET', category_id: 'cat-home' },
    ];
    state.failWrites.add('learned_merchants');

    await expect(migrateLegacyMerchantMemory()).rejects.toThrow();
    expect(state.tables.merchant_memory).toHaveLength(1);
  });

  it('is a no-op once the legacy table is gone', async () => {
    state.tables.merchant_memory = undefined;
    expect(await migrateLegacyMerchantMemory()).toBe(0);
    expect(state.writes).toEqual([]);
  });
});
