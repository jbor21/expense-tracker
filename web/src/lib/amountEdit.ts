/**
 * Editing a charge's amount after it arrives (e.g. paid $90, split it, counts
 * as $45). The amount only ever lives inside the sealed `payload_enc`, so an
 * edit opens the stored blob, changes `amountCents`, and seals it again. The
 * bank's figure is kept inside the same blob as `originalAmountCents` so the
 * app can show "was $90.00" and reset. `message_id`/`line_idx` (ingestion
 * dedup) are never written here, so a re-delivered email can't recreate the
 * charge.
 */
import { open, seal } from '../../../Worker/src/crypto';
import type { TxPayload } from '../../../Worker/src/crypto';
import { loadKeys } from './keys';
import { centsFromInput } from './money';

export type Kind = TxPayload['kind'];

export type ParsedAmount = { ok: true; cents: number } | { ok: false; error: string };

/** The user types the size of the charge ("45", "$45.50"); the sign comes from
 *  the charge's kind, so refunds stay negative. Only `centsFromInput` parses. */
export function parseEditedAmount(input: string, kind: Kind): ParsedAmount {
  const cents = centsFromInput(input);
  if (cents === null) return { ok: false, error: 'Enter an amount like 45 or 45.50.' };
  return { ok: true, cents: kind === 'refund' && cents !== 0 ? -cents : cents };
}

/** Amount as the user should see it in the input box: unsigned, 2 decimals. */
export function amountInputValue(cents: number): string {
  const abs = Math.abs(cents);
  return `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** New payload with `newCents`. Remembers the bank's original amount the first
 *  time it changes, and drops it again when the amount goes back to it. */
export function withEditedAmount(p: TxPayload, newCents: number): TxPayload {
  if (!Number.isSafeInteger(newCents)) throw new Error('Amount must be whole cents');
  if (p.kind === 'refund' ? newCents > 0 : newCents < 0) {
    throw new Error('Amount sign does not match the charge kind');
  }
  const original = p.originalAmountCents ?? p.amountCents;
  const next: TxPayload = { ...p, amountCents: newCents };
  if (newCents === original) delete next.originalAmountCents;
  else next.originalAmountCents = original;
  return next;
}

export interface EditableTxRow {
  payload_enc?: string | null;
  merchant_raw?: string | null;
  amount_cents?: number | null;
  kind?: Kind | null;
  account_last4?: string | null;
}

export interface AmountEditUpdate {
  payload_enc: string;
  /** Present only for a legacy plaintext row: its plaintext columns are cleared. */
  amount_cents?: null;
  kind?: null;
  merchant_raw?: null;
  account_last4?: null;
}

/** The columns to write for an amount edit, plus the resulting payload. A
 *  sealed row is opened from its stored blob (never rebuilt from the display
 *  row), so a blob that won't open fails here instead of being overwritten.
 *  A legacy plaintext row is sealed now and its plaintext columns cleared,
 *  the same way `migrateHistory` does. */
export async function amountEditUpdate(
  row: EditableTxRow,
  newCents: number,
): Promise<{ update: AmountEditUpdate; payload: TxPayload }> {
  const keys = loadKeys();
  if (!keys) throw new Error('No keys to seal payload');

  if (row.payload_enc) {
    const current = await open<TxPayload>(keys.privateKey, row.payload_enc);
    const payload = withEditedAmount(current, newCents);
    return { update: { payload_enc: await seal(keys.publicKeyB64, payload) }, payload };
  }

  if (row.merchant_raw == null || typeof row.amount_cents !== 'number' || !row.kind) {
    throw new Error('Charge is missing its details');
  }
  const payload = withEditedAmount(
    {
      merchant: row.merchant_raw,
      amountCents: row.amount_cents,
      kind: row.kind,
      accountLast4: row.account_last4 ?? null,
    },
    newCents,
  );
  return {
    update: {
      payload_enc: await seal(keys.publicKeyB64, payload),
      amount_cents: null,
      kind: null,
      merchant_raw: null,
      account_last4: null,
    },
    payload,
  };
}
