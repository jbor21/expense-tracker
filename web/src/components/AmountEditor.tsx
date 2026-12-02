import { useState } from 'react';
import { supabase } from '../lib/supabase';
import { formatCents } from '../lib/money';
import { amountEditUpdate, amountInputValue, parseEditedAmount, type Kind } from '../lib/amountEdit';

export interface AmountEditableTxn {
  id: string;
  payload_enc?: string | null;
  merchant_raw?: string | null;
  amount_cents: number;
  kind: Kind;
  account_last4?: string | null;
  original_amount_cents?: number;
}

/** What changed on the row after a save; merge it into the displayed row. */
export interface AmountPatch {
  payload_enc: string;
  amount_cents: number;
  original_amount_cents: number | undefined;
}

/** Inline "Edit amount" for one charge (e.g. a split bill). Re-seals the
 *  charge's encrypted payload with the new amount; the bank's original is
 *  kept inside it so this can show "Bank charged $90.00" and reset. */
export default function AmountEditor({ txn, onSaved }: {
  txn: AmountEditableTxn;
  onSaved: (patch: AmountPatch) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const original = typeof txn.original_amount_cents === 'number' ? txn.original_amount_cents : null;
  const isRefund = txn.kind === 'refund';

  function start() {
    setValue(amountInputValue(txn.amount_cents));
    setError(null);
    setEditing(true);
  }

  async function save(cents: number) {
    if (saving) return;
    if (cents === txn.amount_cents) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const { update, payload } = await amountEditUpdate(txn, cents);
      // Only payload_enc (and, for an old unencrypted row, its cleared
      // plaintext columns) is written; message_id/line_idx stay as they are.
      const { data, error: dbError } = await supabase
        .from('transactions').update(update).eq('id', txn.id).select('id');
      if (dbError || !data || data.length !== 1) throw dbError ?? new Error('Not saved');
      onSaved({
        payload_enc: update.payload_enc,
        amount_cents: payload.amountCents,
        original_amount_cents: payload.originalAmountCents,
      });
      setEditing(false);
    } catch {
      setError("Couldn't save the new amount. Try again.");
    } finally {
      setSaving(false);
    }
  }

  function submit() {
    const parsed = parseEditedAmount(value, txn.kind);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    save(parsed.cents);
  }

  if (!editing) {
    return (
      <div className="space-y-1" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 text-xs">
          <span className="text-faint min-w-0">
            {original !== null ? (
              <>
                Counts as <span className="amount text-ink font-semibold">{formatCents(txn.amount_cents)}</span>
                {' · '}bank {isRefund ? 'refunded' : 'charged'} <span className="amount">{formatCents(original)}</span>
              </>
            ) : (
              <>Paid for someone else too? Change what counts.</>
            )}
          </span>
          <span className="ml-auto flex gap-1.5 shrink-0">
            {original !== null && (
              <button onClick={() => save(original)} disabled={saving}
                className="px-2.5 py-1.5 rounded-full border border-line bg-white text-faint disabled:opacity-50">
                {saving ? 'Saving…' : 'Reset'}
              </button>
            )}
            <button onClick={start} disabled={saving}
              className="px-2.5 py-1.5 rounded-full border border-line bg-white disabled:opacity-50">
              Edit amount
            </button>
          </span>
        </div>
        {error && <p role="alert" className="text-xs text-over">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-1.5" onClick={e => e.stopPropagation()}>
      <div className="flex gap-2">
        <label className="flex items-center flex-1 min-w-0 border border-line rounded-xl px-3 py-2 bg-paper focus-within:border-brand">
          <span className="text-faint amount mr-1">{isRefund ? '−$' : '$'}</span>
          <input
            type="text"
            inputMode="decimal"
            aria-label={isRefund ? 'Refund amount' : 'Charge amount'}
            value={value}
            onChange={e => { setValue(e.target.value); setError(null); }}
            onKeyDown={e => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') setEditing(false); }}
            className="flex-1 min-w-0 bg-transparent outline-none amount"
            autoFocus
          />
        </label>
        <button onClick={submit} disabled={saving}
          className="bg-brand text-white px-4 rounded-xl font-semibold disabled:opacity-50">
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button onClick={() => setEditing(false)} disabled={saving}
          className="px-3 rounded-xl border border-line bg-white font-medium text-faint" aria-label="Cancel">
          ✕
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-over">{error}</p>
      ) : (
        <p className="text-xs text-faint">
          {original !== null
            ? <>Bank {isRefund ? 'refunded' : 'charged'} {formatCents(original)}. Your budget counts what you enter here.</>
            : <>Your budget counts what you enter here. You can reset to {formatCents(txn.amount_cents)} later.</>}
        </p>
      )}
    </div>
  );
}
