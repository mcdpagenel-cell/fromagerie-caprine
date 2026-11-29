'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';

import { IconCheck, IconPlus, IconSave, IconTrash } from '@/components/icons';
import {
  PAYMENT_LABELS,
  PAYMENT_METHODS,
  PRODUCT_LABELS,
  PRODUCTS,
  type ClientPro,
  type PaymentMethod,
  type PriceGrid,
  type Product,
  type SaleEntry,
  type SaleLine,
  type SaleMovementType,
} from '@/lib/types';

type LotStock = { numeroLot: string; date: string | null; restants: Record<Product, number> };
type LineDraft = {
  id: string;
  typeMouvement: SaleMovementType;
  produit: Product;
  quantite: number;
  prixUnitaire: number;
  numeroLot: string;
};

type Props = {
  defaultDate: string;
  initial?: SaleEntry | null;
  clientsPros: ClientPro[];
  prixStandard: PriceGrid;
  onDone?: () => void;
  onCancel?: () => void;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const uid = () => Math.random().toString(36).slice(2, 10);

function priceFor(product: Product, prices: PriceGrid): number {
  return prices[product] ?? 0;
}

function makeLine(typeMouvement: SaleMovementType, produit: Product, prices: PriceGrid, numeroLot = '', quantite = 1): LineDraft {
  return {
    id: uid(),
    typeMouvement,
    produit,
    quantite,
    prixUnitaire: typeMouvement === 'vente' ? priceFor(produit, prices) : 0,
    numeroLot,
  };
}

function linesFromInitial(initial: SaleEntry | null | undefined, prices: PriceGrid): LineDraft[] {
  if (initial?.lignes && initial.lignes.length > 0) {
    return initial.lignes.map((l) => ({
      id: uid(),
      typeMouvement: l.typeMouvement,
      produit: l.produit,
      quantite: l.quantite,
      prixUnitaire: l.prixUnitaire,
      numeroLot: l.numeroLot ?? '',
    }));
  }
  if (!initial) return [makeLine('vente', 'fromages', prices, '', 1)];
  const rows: LineDraft[] = [];
  const push = (typeMouvement: SaleMovementType, produit: Product, quantite: number) => {
    if (quantite <= 0) return;
    rows.push(makeLine(typeMouvement, produit, prices, '', quantite));
  };
  push('vente', 'brousses', initial.venteBrousses); push('vente', 'fromages', initial.venteFromages);
  push('vente', 'faisselles', initial.venteFaisselles); push('vente', 'tomes', initial.venteTomes);
  push('don', 'brousses', initial.consoBrousses); push('don', 'fromages', initial.consoFromages);
  push('don', 'faisselles', initial.consoFaisselles); push('don', 'tomes', initial.consoTomes);
  if (!rows.some((r) => r.typeMouvement === 'vente')) rows.unshift(makeLine('vente', 'fromages', prices, '', 1));
  return rows;
}

export function SaleForm({ defaultDate, initial, clientsPros, prixStandard, onDone, onCancel }: Props) {
  const router = useRouter();
  const [date, setDate] = useState(initial?.date ?? defaultDate);
  const [clientType, setClientType] = useState<'particulier' | 'pro'>(initial?.clientType ?? 'particulier');
  const [clientProId, setClientProId] = useState<number | ''>(initial?.clientProId ?? '');
  const [lots, setLots] = useState<LotStock[]>([]);
  const selectedPro = useMemo(() => clientsPros.find((c) => c.id === clientProId) ?? null, [clientsPros, clientProId]);
  const prices: PriceGrid = useMemo(
    () => clientType === 'pro' && selectedPro
      ? { brousses: selectedPro.prixBrousse, fromages: selectedPro.prixFromage, faisselles: selectedPro.prixFaisselle, tomes: selectedPro.prixTome }
      : prixStandard,
    [clientType, selectedPro, prixStandard],
  );
  const [lines, setLines] = useState<LineDraft[]>(() => linesFromInitial(initial, prixStandard));
  const [montant, setMontant] = useState(initial?.montant ?? 0);
  const [montantTouched, setMontantTouched] = useState(!!initial);
  const [moyen, setMoyen] = useState<PaymentMethod>(initial?.moyen ?? 'especes');
  const [note, setNote] = useState(initial?.note ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/lots').then((r) => r.json()).then((d) => { if (d?.ok && Array.isArray(d.lots)) setLots(d.lots); }).catch(() => {});
  }, []);

  useEffect(() => {
    if (clientType === 'particulier') {
      setClientProId('');
      if (!['especes', 'carte'].includes(moyen)) setMoyen('especes');
    } else if (!clientProId && clientsPros[0]) {
      setClientProId(clientsPros[0].id);
    }
  }, [clientType, clientProId, clientsPros, moyen]);

  useEffect(() => {
    setLines((prev) => prev.map((l) => l.typeMouvement === 'vente' ? { ...l, prixUnitaire: l.prixUnitaire === 0 ? priceFor(l.produit, prices) : l.prixUnitaire } : l));
  }, [prices]);

  const suggested = useMemo(() => round2(lines.filter((l) => l.typeMouvement === 'vente').reduce((a, l) => a + l.quantite * l.prixUnitaire, 0)), [lines]);
  useEffect(() => { if (!montantTouched) setMontant(suggested); }, [suggested, montantTouched]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 2600); return () => clearTimeout(t); }, [toast]);

  const lotsFor = (product: Product) => lots.filter((l) => (l.restants[product] ?? 0) > 0.0001);
  const defaultLotFor = (product: Product) => lotsFor(product)[0]?.numeroLot ?? '';
  const remainingFor = (numeroLot: string, product: Product) => lots.find((l) => l.numeroLot === numeroLot)?.restants[product];

  const addLine = (typeMouvement: SaleMovementType) => {
    const produit: Product = 'fromages';
    setLines((prev) => [...prev, { id: uid(), typeMouvement, produit, quantite: 1, prixUnitaire: typeMouvement === 'vente' ? priceFor(produit, prices) : 0, numeroLot: defaultLotFor(produit) }]);
  };
  const updateLine = (id: string, patch: Partial<LineDraft>) => {
    setLines((prev) => prev.map((l) => {
      if (l.id !== id) return l;
      const next = { ...l, ...patch };
      if (patch.produit && patch.produit !== l.produit) {
        next.numeroLot = next.numeroLot || defaultLotFor(patch.produit);
        if (next.typeMouvement === 'vente' && (l.prixUnitaire === priceFor(l.produit, prices) || l.prixUnitaire === 0)) {
          next.prixUnitaire = priceFor(patch.produit, prices);
        }
      }
      if (patch.typeMouvement === 'don') next.prixUnitaire = 0;
      if (patch.typeMouvement === 'vente' && l.typeMouvement === 'don') next.prixUnitaire = priceFor(next.produit, prices);
      return next;
    }));
    if (patch.quantite !== undefined || patch.prixUnitaire !== undefined || patch.typeMouvement !== undefined) setMontantTouched(false);
  };
  const removeLine = (id: string) => { setLines((prev) => prev.filter((l) => l.id !== id)); setMontantTouched(false); };

  const availablePaymentMethods = clientType === 'pro' ? PAYMENT_METHODS : (['especes', 'carte'] as const);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const cleanLines = lines.filter((l) => l.quantite > 0);
    const totalPieces = cleanLines.reduce((a, l) => a + l.quantite, 0);
    const soldPieces = cleanLines.filter((l) => l.typeMouvement === 'vente').reduce((a, l) => a + l.quantite, 0);
    const effectiveMontant = montant > 0 ? montant : soldPieces > 0 && suggested > 0 ? suggested : montant;
    if (effectiveMontant <= 0 && totalPieces <= 0) { setError('Saisissez au moins une ligne ou un montant.'); return; }
    if (clientType === 'pro' && !clientProId) { setError('Sélectionnez un client professionnel.'); return; }
    setSaving(true); setError(null);
    try {
      const res = await fetch('/api/ventes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: initial?.id && initial.id > 0 ? initial.id : undefined,
          date, montant: effectiveMontant, moyen, note, clientType,
          clientProId: clientType === 'pro' ? clientProId : null,
          clientNom: clientType === 'pro' ? selectedPro?.nomSociete ?? '' : '',
          reglee: clientType === 'pro' ? moyen !== 'en_attente' : true,
          lignes: cleanLines.map((l) => ({ typeMouvement: l.typeMouvement, produit: l.produit, quantite: l.quantite, prixUnitaire: l.typeMouvement === 'vente' ? l.prixUnitaire : 0, numeroLot: l.numeroLot })),
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; sale?: SaleEntry } | null;
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setError(null);
      setToast(initial ? 'Vente modifiée' : 'Vente enregistrée');
      onDone?.();
      router.refresh();
      if (!initial) {
        if (clientType === 'pro' && data?.sale && window.confirm('Vente enregistrée. Éditer/imprimer la facture maintenant ?')) {
          window.open(`/pros?facture=${data.sale.id}`, '_blank', 'noopener,noreferrer');
        }
        setLines([makeLine('vente', 'fromages', prixStandard, '', 1)]);
        setMontant(0);
        setMontantTouched(false);
        setNote('');
        setMoyen('especes');
        setClientType('particulier');
        setClientProId('');
      }
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : 'Enregistrement impossible.');
    } finally { setSaving(false); }
  };

  const renderSaleLines = () => {
    const filtered = lines.filter((l) => l.typeMouvement === 'vente');
    const total = round2(filtered.reduce((a, l) => a + l.quantite * l.prixUnitaire, 0));
    return (
      <div className="rounded-xl border border-brand/30 bg-brand-soft/15 p-3 sm:p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[12px] font-bold uppercase tracking-wide text-brand-dark">Ventes</p>
            <p className="text-[11px] text-ink-soft">Saisissez le produit, le lot, la quantité et le prix unitaire. Le montant est calculé automatiquement.</p>
          </div>
          <span className="rounded-full bg-white px-2.5 py-1 text-[11px] font-bold text-brand-dark shadow-sm">Total ventes {total.toFixed(2)} €</span>
        </div>
        <div className="space-y-2.5">
          {filtered.map((line, idx) => {
            const options = lotsFor(line.produit);
            const remaining = remainingFor(line.numeroLot, line.produit);
            const lineTotal = round2(line.quantite * line.prixUnitaire);
            return (
              <div key={line.id} className="rounded-xl border border-line bg-white p-3 shadow-sm">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-ink-soft/80">Ligne vente {idx + 1}</span>
                  {filtered.length > 1 ? (
                    <button type="button" onClick={() => removeLine(line.id)} className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-[11px] font-semibold text-danger hover:bg-danger-soft" aria-label="Supprimer la ligne">
                      <IconTrash className="h-3.5 w-3.5" /> Supprimer
                    </button>
                  ) : null}
                </div>
                <div className="grid gap-2 sm:grid-cols-12">
                  <label className="sm:col-span-3">
                    <span className="field-label">Produit</span>
                    <select className="field-input h-10 text-[12px]" value={line.produit} onChange={(e) => updateLine(line.id, { produit: e.target.value as Product })}>
                      {PRODUCTS.map((p) => <option key={p} value={p}>{PRODUCT_LABELS[p]}</option>)}
                    </select>
                  </label>
                  <label className="sm:col-span-3">
                    <span className="field-label">N° de lot</span>
                    <input list={`lots-sale-${line.id}`} className="field-input h-10 text-[12px]" value={line.numeroLot} onChange={(e) => updateLine(line.id, { numeroLot: e.target.value })} placeholder={defaultLotFor(line.produit) || 'JJ/MM/AAAA'} />
                    <datalist id={`lots-sale-${line.id}`}>
                      {options.map((l) => <option key={l.numeroLot} value={l.numeroLot}>{`${l.numeroLot} (${l.restants[line.produit]} restants)`}</option>)}
                    </datalist>
                    <span className="mt-0.5 block text-[10px] text-ink-soft">{remaining !== undefined ? `Restant lot: ${remaining} pcs` : options.length > 0 ? 'Choisir un lot avec stock' : 'Aucun lot en stock détecté'}</span>
                  </label>
                  <label className="sm:col-span-2">
                    <span className="field-label">Quantité</span>
                    <input type="number" min={0} step={1} className="field-input h-10 text-[12px]" value={line.quantite} onChange={(e) => updateLine(line.id, { quantite: Math.max(0, Number(e.target.value || 0)) })} />
                  </label>
                  <label className="sm:col-span-2">
                    <span className="field-label">Prix unitaire €</span>
                    <input type="number" min={0} step={0.01} className="field-input h-10 text-[12px]" value={line.prixUnitaire} onChange={(e) => updateLine(line.id, { prixUnitaire: Math.max(0, Number(e.target.value || 0)) })} />
                  </label>
                  <div className="sm:col-span-2">
                    <span className="field-label">Total ligne</span>
                    <div className="grid h-10 place-items-center rounded-xl border border-brand/20 bg-brand-soft/30 text-[13px] font-bold text-brand-dark">{lineTotal.toFixed(2)} €</div>
                  </div>
                </div>
              </div>
            );
          })}
          <button type="button" onClick={() => addLine('vente')} className="text-[11px] font-semibold text-brand-dark underline underline-offset-2 hover:text-brand">
            + Ajouter un autre produit / lot
          </button>
        </div>
      </div>
    );
  };

  const renderDonLines = () => {
    const filtered = lines.filter((l) => l.typeMouvement === 'don');
    return (
      <div className="rounded-xl border border-olive/25 bg-olive-soft/20 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wide text-olive">Dons & consommation personnelle</p>
            <p className="text-[10.5px] text-ink-soft">Sorties sans encaissement, déduites du stock. Tracez aussi le lot si disponible.</p>
          </div>
          <button type="button" onClick={() => addLine('don')} className="inline-flex h-9 items-center gap-1 rounded-lg bg-olive px-3 text-[11px] font-bold text-white">
            <IconPlus className="h-3.5 w-3.5" /> Ajouter une ligne
          </button>
        </div>
        <div className="space-y-2">
          {filtered.length === 0 ? <p className="rounded-lg border border-dashed border-line bg-white/60 px-3 py-2 text-[11px] text-ink-soft">Aucune ligne. Cliquez sur « Ajouter une ligne ».</p> : null}
          {filtered.map((line) => {
            const options = lotsFor(line.produit);
            return (
              <div key={line.id} className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-white p-2.5 sm:grid-cols-12">
                <label className="sm:col-span-2">
                  <span className="field-label">Produit</span>
                  <select className="field-input h-10 text-[12px]" value={line.produit} onChange={(e) => updateLine(line.id, { produit: e.target.value as Product })}>
                    {PRODUCTS.map((p) => <option key={p} value={p}>{PRODUCT_LABELS[p]}</option>)}
                  </select>
                </label>
                <label className="sm:col-span-4">
                  <span className="field-label">N° de lot</span>
                  <input list={`lots-don-${line.id}`} className="field-input h-10 text-[12px]" value={line.numeroLot} onChange={(e) => updateLine(line.id, { numeroLot: e.target.value })} placeholder={defaultLotFor(line.produit) || 'JJ/MM/AAAA'} />
                  <datalist id={`lots-don-${line.id}`}>
                    {options.map((l) => <option key={l.numeroLot} value={l.numeroLot}>{`${l.numeroLot} (${l.restants[line.produit]} restants)`}</option>)}
                  </datalist>
                </label>
                <label className="sm:col-span-2">
                  <span className="field-label">Qté</span>
                  <input type="number" min={0} step={1} className="field-input h-10 text-[12px]" value={line.quantite} onChange={(e) => updateLine(line.id, { quantite: Math.max(0, Number(e.target.value || 0)) })} />
                </label>
                <label className="sm:col-span-2">
                  <span className="field-label">Prix U. €</span>
                  <input type="number" min={0} step={0.01} disabled className="field-input h-10 text-[12px] disabled:bg-cream/60" value={0} onChange={() => {}} />
                </label>
                <div className="flex items-end justify-between gap-2 sm:col-span-2">
                  <div className="text-[11px] text-ink-soft">
                    <div className="font-semibold uppercase tracking-wide">Total</div>
                    <div className="num font-bold text-ink">—</div>
                  </div>
                  <button type="button" onClick={() => removeLine(line.id)} className="h-10 rounded-lg px-2 text-danger hover:bg-danger-soft" aria-label="Supprimer la ligne"><IconTrash className="h-4 w-4" /></button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <form onSubmit={submit} className="space-y-3.5">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="field-label" htmlFor="sale-date">Date</label>
          <input id="sale-date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className="field-input" />
        </div>
        <div>
          <span className="field-label">Type de client</span>
          <div className="grid grid-cols-2 gap-2">
            {(['particulier', 'pro'] as const).map((t) => (
              <button key={t} type="button" aria-pressed={clientType === t} onClick={() => setClientType(t)}
                className={`h-11 rounded-xl border px-3 text-[12px] font-semibold transition ${clientType === t ? 'border-brand bg-brand text-white' : 'border-line bg-white text-ink-soft hover:border-brand/40'}`}>
                {t === 'particulier' ? 'Particulier' : 'Client pro'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {clientType === 'pro' ? (
        <div>
          <label className="field-label">Client professionnel</label>
          <select value={clientProId} onChange={(e) => { setClientProId(Number(e.target.value)); setMontantTouched(false); }} className="field-input">
            <option value="">Sélectionner…</option>
            {clientsPros.map((c) => <option key={c.id} value={c.id}>{c.nomSociete}</option>)}
          </select>
          {clientsPros.length === 0 ? <p className="mt-1 text-[11px] text-danger">Ajoutez un client pro dans Réglages.</p> : null}
        </div>
      ) : null}

      {renderSaleLines()}
      {renderDonLines()}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1.5">
          <span className="field-label">Montant total</span>
          <div className="relative">
            <input type="number" min={0} step={0.01} value={montant} onChange={(e) => { setMontant(Number(e.target.value || 0)); setMontantTouched(true); }} className="field-input pr-12" />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[12px] font-semibold text-ink-soft">€</span>
          </div>
          <span className="text-[10.5px] text-ink-soft">{montantTouched ? `Suggestion: ${suggested.toFixed(2)} €` : 'Pré-calculé automatiquement'}</span>
        </label>
        <div>
          <span className="field-label">Moyen de paiement</span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-label="Moyen de paiement">
            {availablePaymentMethods.map((m) => {
              const active = moyen === m;
              return (
                <button key={m} type="button" aria-pressed={active} onClick={() => setMoyen(m)}
                  className={`h-10 rounded-xl border px-2 text-[11px] font-semibold transition ${active ? 'border-brand bg-brand text-white shadow-sm' : 'border-line bg-white text-ink-soft hover:border-brand/40'}`}>
                  {PAYMENT_LABELS[m]}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {clientType === 'pro' ? (
        <div className={`rounded-xl border px-3 py-2.5 text-[12px] font-semibold ${moyen === 'en_attente' ? 'border-danger/30 bg-danger-soft text-danger' : 'border-olive/30 bg-olive-soft text-olive'}`}>
          {moyen === 'en_attente' ? 'Facture non réglée (paiement en attente). Le statut pourra être modifié dans l’onglet Pros.' : 'Facture considérée réglée. Le statut pourra être ajusté dans l’onglet Pros.'}
        </div>
      ) : null}

      <div>
        <label className="field-label" htmlFor="sale-note">Note / détail <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-ink-soft/70">facultatif</span></label>
        <input id="sale-note" type="text" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)}
          placeholder="Ex : marché, commande, détail produits" className="w-full rounded-xl border border-line bg-white px-3 py-2.5 text-sm outline-none transition focus:border-brand focus:ring-4 focus:ring-brand/15" />
      </div>

      {error ? <p className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] font-semibold text-danger">{error}</p> : null}

      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className="btn-primary h-11 flex-1 px-4 sm:flex-none">
          <IconSave className="h-4 w-4" />
          {saving ? 'Enregistrement…' : initial ? 'Enregistrer les modifications' : 'Enregistrer la saisie'}
        </button>
        {onCancel ? <button type="button" onClick={onCancel} className="btn-secondary h-11 px-4">Annuler</button> : null}
        {toast ? <span className="ml-auto inline-flex items-center gap-1.5 text-[12px] font-semibold text-olive"><IconCheck className="h-4 w-4" />{toast}</span> : null}
      </div>
    </form>
  );
}
