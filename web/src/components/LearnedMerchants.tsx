import { useEffect, useState } from 'react';
import {
  forgetMerchantMemory,
  loadMerchantMemory,
  sortedEntries,
  updateMemoryCategory,
} from '../lib/merchantMemory';

type Entry = { merchant: string; categoryId: string };

export default function LearnedMerchants({ categories }: { categories: { id: string; name: string; archived?: boolean }[] }) {
  const [rows, setRows] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  async function load() {
    setLoading(true);
    try {
      setRows(sortedEntries(await loadMerchantMemory()));
      setFailed(false);
    } catch {
      setFailed(true);
    }
    setLoading(false);
  }

  useEffect(() => {
    load();
  }, []);

  async function onCategoryChange(merchant: string, categoryId: string) {
    try {
      await updateMemoryCategory(merchant, categoryId);
      setRows(prev => prev.map(r => (r.merchant === merchant ? { ...r, categoryId } : r)));
    } catch {
      load();
    }
  }

  async function onForget(merchant: string) {
    try {
      await forgetMerchantMemory(merchant);
      setRows(prev => prev.filter(r => r.merchant !== merchant));
    } catch {
      load();
    }
  }

  const activeCategories = categories.filter(c => !c.archived);

  return (
    <div>
      <p className="text-sm text-faint mb-3">
        Places Tally will categorize automatically. Changing here affects future charges only.
      </p>
      {loading ? (
        <p className="text-sm text-faint">Loading…</p>
      ) : failed ? (
        <p className="text-sm text-faint">Couldn&rsquo;t unlock learned merchants on this device.</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-faint">
          Nothing learned yet. On Activity, pick a category for a charge — future charges from that place will match.
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map(row => (
            <li key={row.merchant} className="flex items-center gap-2">
              <span className="flex-1 min-w-0 text-sm font-medium truncate" title={row.merchant}>
                {row.merchant}
              </span>
              <select
                value={row.categoryId}
                onChange={e => onCategoryChange(row.merchant, e.target.value)}
                className="border border-line rounded-xl px-2 py-1.5 bg-paper text-sm max-w-[42%] outline-none focus:border-brand">
                {activeCategories.map(c => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => onForget(row.merchant)}
                className="text-xs px-2 py-1.5 rounded-xl border border-line text-faint shrink-0">
                Forget
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
