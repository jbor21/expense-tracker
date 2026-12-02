import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { amountEditUpdate, amountInputValue, parseEditedAmount, withEditedAmount } from './amountEdit';
import { decryptTxRows, sealTxPayload } from './txcrypto';
import { loadKeys, newRecovery, storeEntropy } from './keys';
import { open } from '../../../Worker/src/crypto';
import type { TxPayload } from '../../../Worker/src/crypto';

const purchase: TxPayload = { merchant: 'Dinner Place', amountCents: 9000, kind: 'purchase', accountLast4: '4321' };
const refund: TxPayload = { merchant: 'Shoe Shop', amountCents: -6000, kind: 'refund', accountLast4: null };

describe('parseEditedAmount', () => {
  it('parses through centsFromInput', () => {
    expect(parseEditedAmount('45', 'purchase')).toEqual({ ok: true, cents: 4500 });
    expect(parseEditedAmount('$1,234.5', 'purchase')).toEqual({ ok: true, cents: 123450 });
    expect(parseEditedAmount('0', 'purchase')).toEqual({ ok: true, cents: 0 });
  });

  it('keeps refunds negative', () => {
    expect(parseEditedAmount('30', 'refund')).toEqual({ ok: true, cents: -3000 });
    expect(parseEditedAmount('0', 'refund')).toEqual({ ok: true, cents: 0 });
  });

  it('rejects anything ambiguous instead of guessing', () => {
    for (const bad of ['', '   ', 'abc', '45.555', '-45', '4.5.0', '1e3']) {
      expect(parseEditedAmount(bad, 'purchase').ok).toBe(false);
    }
  });
});

describe('amountInputValue', () => {
  it('shows the unsigned amount with two decimals', () => {
    expect(amountInputValue(9000)).toBe('90.00');
    expect(amountInputValue(-6005)).toBe('60.05');
    expect(amountInputValue(7)).toBe('0.07');
  });
});

describe('withEditedAmount', () => {
  it('sets the new amount and remembers the original', () => {
    expect(withEditedAmount(purchase, 4500)).toEqual({ ...purchase, amountCents: 4500, originalAmountCents: 9000 });
  });

  it('keeps the first original across repeated edits', () => {
    const once = withEditedAmount(purchase, 4500);
    expect(withEditedAmount(once, 3000)).toEqual({ ...purchase, amountCents: 3000, originalAmountCents: 9000 });
  });

  it('drops the original when reset back to it', () => {
    const once = withEditedAmount(purchase, 4500);
    const reset = withEditedAmount(once, 9000);
    expect(reset).toEqual(purchase);
    expect('originalAmountCents' in reset).toBe(false);
  });

  it('handles refunds with negative cents', () => {
    expect(withEditedAmount(refund, -3000)).toEqual({ ...refund, amountCents: -3000, originalAmountCents: -6000 });
  });

  it('refuses a sign that does not match the kind, or fractional cents', () => {
    expect(() => withEditedAmount(purchase, -100)).toThrow();
    expect(() => withEditedAmount(refund, 100)).toThrow();
    expect(() => withEditedAmount(purchase, 45.5)).toThrow();
  });

  it('does not mutate its input', () => {
    const copy = { ...purchase };
    withEditedAmount(purchase, 100);
    expect(purchase).toEqual(copy);
  });
});

describe('amountEditUpdate', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) || null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    storeEntropy(newRecovery().entropy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('re-seals a sealed row with only payload_enc, and decrypts to the new amount', async () => {
    const enc = await sealTxPayload(purchase);
    const { update, payload } = await amountEditUpdate({ payload_enc: enc }, 4500);

    expect(Object.keys(update)).toEqual(['payload_enc']);
    expect(update.payload_enc).not.toBe(enc);
    expect(update.payload_enc).not.toContain('4500');
    expect(payload).toEqual({ ...purchase, amountCents: 4500, originalAmountCents: 9000 });

    const keys = loadKeys()!;
    expect(await open<TxPayload>(keys.privateKey, update.payload_enc)).toEqual(payload);

    const [row] = await decryptTxRows([{ id: 't1', message_id: 'm1', line_idx: 0, payload_enc: update.payload_enc }]);
    expect(row).toMatchObject({
      id: 't1', message_id: 'm1', line_idx: 0,
      merchant_raw: 'Dinner Place', amount_cents: 4500, original_amount_cents: 9000, kind: 'purchase', account_last4: '4321',
    });
  });

  it('a reset decrypts with no original amount', async () => {
    const edited = await amountEditUpdate({ payload_enc: await sealTxPayload(purchase) }, 4500);
    const reset = await amountEditUpdate({ payload_enc: edited.update.payload_enc }, 9000);
    const [row] = await decryptTxRows([{ id: 't1', payload_enc: reset.update.payload_enc }]);
    expect(row.amount_cents).toBe(9000);
    expect('original_amount_cents' in row).toBe(false);
  });

  it('seals a legacy plaintext row and clears its plaintext columns', async () => {
    const { update } = await amountEditUpdate(
      { payload_enc: null, merchant_raw: 'Old Store', amount_cents: -2000, kind: 'refund', account_last4: '1111' },
      -1000,
    );
    expect(update).toMatchObject({ amount_cents: null, kind: null, merchant_raw: null, account_last4: null });
    const keys = loadKeys()!;
    expect(await open<TxPayload>(keys.privateKey, update.payload_enc)).toEqual({
      merchant: 'Old Store', amountCents: -1000, kind: 'refund', accountLast4: '1111', originalAmountCents: -2000,
    });
  });

  it('refuses to overwrite a payload it cannot open', async () => {
    await expect(amountEditUpdate({ payload_enc: 'bad_data' }, 4500)).rejects.toThrow();
  });

  it('refuses without keys', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    await expect(amountEditUpdate({ payload_enc: 'x' }, 4500)).rejects.toThrow('No keys');
  });
});
