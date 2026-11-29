'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { NumberField } from '@/components/day/NumberField';
import { IconCheck, IconTrash } from '@/components/icons';
import { fmtNumber, formatDateLong, todayISO } from '@/lib/format';
import type { InventoryEntry, Stock } from '@/lib/types';

const inputClass =
  'h-11 w-full rounded-xl border border-line bg-white px-3 text-[15px] outline-none transition focus:border-brand focus:ring-4 focus:ring-brand/15';

export function InventoryPanel({
  initialInventories,
  defaultStock,
}: {
  initialInventories: InventoryEntry[];
  defaultStock: Stock;
}) {
  const router = useRouter();
  const [date, setDate] = useState(todayISO());
  const [stock, setStock] = useState<Stock>(defaultStock);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const loadInventoryForDate = async (nextDate: string) => {
    setDate(nextDate);
    setMessage(null);
    try {
      const res = await fetch(`/api/inventaire?date=${encodeURIComponent(nextDate)}`, { cache: 'no-store' });
      const data = (await res.json()) as { ok: boolean; inventory?: InventoryEntry | null };
      if (!res.ok || !data.ok) return;
      if (data.inventory) {
        setStock(data.inventory.stock);
        setNote(data.inventory.note ?? '');
      } else {
        setStock(defaultStock);
        setNote('');
      }
    } catch {
      // Ignore prefill errors; user can still type values.
    }
  };

  const save = async () => {
    setBusy('save');
    setMessage(null);
    try {
      const res = await fetch('/api/inventaire', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, stock, note }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? 'Enregistrement impossible.');
      setMessage({ tone: 'ok', text: `Inventaire enregistré pour le ${formatDateLong(date)}.` });
      router.refresh();
    } catch (err) {
      setMessage({ tone: 'error', text: err instanceof Error ? err.message : 'Enregistrement impossible.' });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (invDate: string) => {
    if (!window.confirm(`Supprimer l'inventaire du ${formatDateLong(invDate)} ? Le calcul reprendra sur la base précédente.`)) {
      return;
    }
    setBusy('delete');
    setMessage(null);
    try {
      const res = await fetch(`/api/inventaire?date=${encodeURIComponent(invDate)}`, { method: 'DELETE' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? 'Suppression impossible.');
      if (invDate === date) {
        setStock(defaultStock);
        setNote('');
      }
      setMessage({ tone: 'ok', text: `Inventaire du ${formatDateLong(invDate)} supprimé.` });
      router.refresh();
    } catch (err) {
      setMessage({ tone: 'error', text: err instanceof Error ? err.message : 'Suppression impossible.' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-brand/20 bg-brand-soft/20 p-3.5 text-[11.5px] leading-relaxed text-ink-soft">
        <strong className="text-ink">Recalage d’inventaire physique.</strong> Le stock saisi ici devient la base de calcul
        à partir de cette date. L’historique antérieur reste inchangé ; seuls les stocks à partir de la date d’inventaire
        sont recalculés.
      </div>

      <div className="grid gap-3 sm:grid-cols-[minmax(0,180px)_1fr]">
        <div>
          <label htmlFor="inventory-date" className="field-label">Date d’inventaire</label>
          <input
            id="inventory-date"
            type="date"
            value={date}
            onChange={(e) => void loadInventoryForDate(e.target.value)}
            className={inputClass}
          />
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <NumberField label="Brousses" unit="pcs" value={stock.brousses} onChange={(v) => setStock((s) => ({ ...s, brousses: v }))} />
          <NumberField label="Fromages" unit="pcs" value={stock.fromages} onChange={(v) => setStock((s) => ({ ...s, fromages: v }))} />
          <NumberField label="Faisselles" unit="pcs" value={stock.faisselles} onChange={(v) => setStock((s) => ({ ...s, faisselles: v }))} />
          <NumberField label="Tomes" unit="pcs" value={stock.tomes} onChange={(v) => setStock((s) => ({ ...s, tomes: v }))} />
        </div>
      </div>

      <div>
        <label htmlFor="inventory-note" className="field-label">Note (optionnel)</label>
        <input
          id="inventory-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ex. comptage cave, casse constatée, recalage marché…"
          className={inputClass}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={busy !== null} className="btn-primary h-11 px-5">
          {busy === 'save' ? 'Enregistrement…' : 'Enregistrer l’inventaire'}
        </button>
        {message ? (
          <span className={`text-[12px] font-semibold ${message.tone === 'ok' ? 'text-olive' : 'text-danger'}`}>
            {message.tone === 'ok' ? <IconCheck className="mr-1 inline h-4 w-4" /> : null}
            {message.text}
          </span>
        ) : null}
      </div>

      <div className="border-t border-line/60 pt-3">
        <h3 className="text-[12px] font-bold uppercase tracking-wide text-ink-soft">Inventaires enregistrés</h3>
        {initialInventories.length === 0 ? (
          <p className="mt-2 text-[12px] text-ink-soft">Aucun inventaire physique enregistré.</p>
        ) : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[560px] text-[12px]">
              <thead>
                <tr className="border-b border-line/70 text-left text-ink-soft">
                  <th className="px-2 py-2 font-semibold">Date</th>
                  <th className="px-2 py-2 font-semibold">Stock constaté</th>
                  <th className="px-2 py-2 font-semibold">Note</th>
                  <th className="px-2 py-2 font-semibold"></th>
                </tr>
              </thead>
              <tbody>
                {initialInventories.map((inv) => (
                  <tr key={inv.date} className="border-b border-line/40">
                    <td className="px-2 py-2 font-medium text-ink">{formatDateLong(inv.date)}</td>
                    <td className="px-2 py-2 text-ink-soft">
                      B {fmtNumber(inv.stock.brousses, 0)} · F {fmtNumber(inv.stock.fromages, 0)} · Fa {fmtNumber(inv.stock.faisselles, 0)} · T {fmtNumber(inv.stock.tomes, 0)}
                    </td>
                    <td className="px-2 py-2 text-ink-soft">{inv.note || '—'}</td>
                    <td className="px-2 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => void remove(inv.date)}
                        disabled={busy !== null}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-danger/80 hover:bg-danger-soft hover:text-danger"
                      >
                        <IconTrash className="h-3.5 w-3.5" /> Supprimer
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
