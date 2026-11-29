'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { SaleForm } from './SaleForm';
import { IconPencil, IconTrash } from '@/components/icons';
import { fmtEur, fmtNumber } from '@/lib/format';
import { PAYMENT_LABELS, type ClientPro, type PriceGrid, type SaleEntry } from '@/lib/types';

function qtyLabel(s: SaleEntry, kind: 'vente' | 'conso'): string {
  const lines = s.lignes?.filter((l) => (kind === 'vente' ? l.typeMouvement === 'vente' : l.typeMouvement === 'don'));
  if (lines && lines.length > 0) {
    return lines.map((l) => `${fmtNumber(l.quantite, 0)} ${l.produit.slice(0, 2)}.${l.numeroLot ? ` [${l.numeroLot}]` : ''}`).join(' · ');
  }
  const parts = kind === 'vente'
    ? [
        s.venteBrousses ? `${fmtNumber(s.venteBrousses, 0)} br.` : null,
        s.venteFromages ? `${fmtNumber(s.venteFromages, 0)} fr.` : null,
        s.venteFaisselles ? `${fmtNumber(s.venteFaisselles, 0)} faiss.` : null,
        s.venteTomes ? `${fmtNumber(s.venteTomes, 0)} tomes` : null,
      ]
    : [
        s.consoBrousses ? `${fmtNumber(s.consoBrousses, 0)} br.` : null,
        s.consoFromages ? `${fmtNumber(s.consoFromages, 0)} fr.` : null,
        s.consoFaisselles ? `${fmtNumber(s.consoFaisselles, 0)} faiss.` : null,
        s.consoTomes ? `${fmtNumber(s.consoTomes, 0)} tomes` : null,
      ];
  return parts.filter(Boolean).join(' · ');
}

export function SalesList({
  sales,
  clientsPros,
  prixStandard,
}: {
  sales: SaleEntry[];
  clientsPros: ClientPro[];
  prixStandard: PriceGrid;
}) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const remove = async (sale: SaleEntry) => {
    if (!window.confirm('Êtes-vous sûr de vouloir supprimer cette vente ?')) return;
    setBusyId(sale.id);
    try {
      const res = await fetch(`/api/ventes?id=${sale.id}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      router.refresh();
    } catch (err) {
      console.error(err);
      window.alert(err instanceof Error ? err.message : 'Suppression impossible. Vérifiez la connexion au serveur.');
    } finally {
      setBusyId(null);
    }
  };

  /* Statut réglée modifié dans l'onglet Pros. */

  if (sales.length === 0) {
    return (
      <div className="px-4 py-8 text-center">
        <p className="text-[13px] font-semibold text-ink-soft">Aucune vente enregistrée ce jour</p>
        <p className="mt-1 text-[11.5px] text-ink-soft/80">Utilisez le formulaire ci-dessus pour saisir la première vente.</p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-line/60">
      {sales.map((sale) =>
        editingId === sale.id ? (
          <li key={sale.id} className="p-3.5 sm:p-4">
            <SaleForm
              defaultDate={sale.date}
              initial={sale}
              clientsPros={clientsPros}
              prixStandard={prixStandard}
              onDone={() => setEditingId(null)}
              onCancel={() => setEditingId(null)}
            />
          </li>
        ) : (
          <li key={sale.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:px-4">
            <span className={`chip shrink-0 ${sale.moyen === 'especes' ? 'bg-olive-soft text-olive' : sale.moyen === 'carte' ? 'bg-brand-soft text-brand-dark' : 'bg-cream text-ink-soft'}`}>
              {PAYMENT_LABELS[sale.moyen]}
            </span>
            {sale.clientType === 'pro' ? (
              <span className="chip shrink-0 bg-ink/5 text-ink">{sale.clientNom || 'Client pro'}</span>
            ) : null}
            <span className="min-w-0 flex-1 text-[12.5px] text-ink-soft">
              <div className="mb-0.5 flex flex-wrap gap-1">
                {qtyLabel(sale, 'vente') !== '—' ? <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[10px] font-bold text-brand-dark">Vente</span> : null}
                {qtyLabel(sale, 'conso') !== '—' ? <span className="rounded-full bg-olive-soft px-2 py-0.5 text-[10px] font-bold text-olive">Don / Conso</span> : null}
              </div>
              {qtyLabel(sale, 'vente') !== '—' ? <div><span className="font-semibold text-brand-dark">Vente :</span> {qtyLabel(sale, 'vente')}</div> : null}
              {qtyLabel(sale, 'conso') !== '—' ? <div className="text-[11.5px]"><span className="font-semibold text-olive">Don/Conso :</span> {qtyLabel(sale, 'conso')}</div> : null}
              {qtyLabel(sale, 'vente') === '—' && qtyLabel(sale, 'conso') === '—' ? (sale.note || <span className="text-ink-soft/50">—</span>) : null}
              {sale.note && (qtyLabel(sale, 'vente') !== '—' || qtyLabel(sale, 'conso') !== '—') ? <div className="text-[11.5px] text-ink-soft/70">{sale.note}</div> : null}
            </span>
            {sale.clientType === 'pro' ? (
              <span className={`shrink-0 rounded-full px-2.5 py-1 text-[10px] font-bold ${sale.reglee ? 'bg-olive-soft text-olive' : 'bg-danger-soft text-danger'}`}>
                {sale.reglee ? 'Réglée' : 'Non réglée'}
              </span>
            ) : null}
            {sale.numeroFacture ? <span className="shrink-0 text-[10px] font-semibold text-ink-soft">{sale.numeroFacture}</span> : null}
            <span className="num shrink-0 text-[15px] font-bold text-ink">{fmtEur(sale.montant)}</span>
            <span className="flex shrink-0 items-center gap-1">
              {sale.clientType === 'pro' ? (
                <a href={`/pros?facture=${sale.id}`} target="_blank" rel="noreferrer" className="btn-ghost h-9 px-2.5 text-[12px]">
                  Facture
                </a>
              ) : null}
              <button type="button" onClick={() => setEditingId(sale.id)} className="btn-ghost h-9 px-2.5 text-[12px]" aria-label={`Modifier la vente de ${fmtEur(sale.montant)}`}>
                <IconPencil className="h-4 w-4" /> Modifier
              </button>
              {!sale.numeroFacture ? (
                <button type="button" disabled={busyId === sale.id} onClick={() => void remove(sale)} className="btn-ghost h-9 px-2.5 text-[12px] text-danger/80 hover:bg-danger-soft hover:text-danger" aria-label={`Supprimer la vente de ${fmtEur(sale.montant)}`}>
                  <IconTrash className="h-4 w-4" /> Supprimer
                </button>
              ) : null}
            </span>
          </li>
        ),
      )}
    </ul>
  );
}
