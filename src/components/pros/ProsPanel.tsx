'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { fmtEur, fmtNumber, formatDateLong, todayISO } from '@/lib/format';
import { PAYMENT_LABELS, PRODUCT_LABELS, type ClientPro, type SaleEntry, type Settings } from '@/lib/types';

type Props = {
  settings: Settings;
  clients: ClientPro[];
  initialSales: SaleEntry[];
  initialYear: number;
};

function saleLines(sale: SaleEntry, client: ClientPro | undefined) {
  if (sale.lignes && sale.lignes.length > 0) {
    return sale.lignes
      .filter((l) => l.typeMouvement === 'vente' && l.quantite > 0)
      .map((l) => ({
        label: PRODUCT_LABELS[l.produit],
        lot: l.numeroLot || '—',
        qty: l.quantite,
        pu: l.prixUnitaire,
        total: Math.round(l.quantite * l.prixUnitaire * 100) / 100,
      }));
  }
  const prices = client
    ? {
        brousses: client.prixBrousse,
        fromages: client.prixFromage,
        faisselles: client.prixFaisselle,
        tomes: client.prixTome,
      }
    : { brousses: 0, fromages: 0, faisselles: 0, tomes: 0 };
  const rows = [
    { label: PRODUCT_LABELS.brousses, lot: '—', qty: sale.venteBrousses, pu: prices.brousses },
    { label: PRODUCT_LABELS.fromages, lot: '—', qty: sale.venteFromages, pu: prices.fromages },
    { label: PRODUCT_LABELS.faisselles, lot: '—', qty: sale.venteFaisselles, pu: prices.faisselles },
    { label: PRODUCT_LABELS.tomes, lot: '—', qty: sale.venteTomes, pu: prices.tomes },
  ].filter((r) => r.qty > 0);
  return rows.map((r) => ({ ...r, total: Math.round(r.qty * r.pu * 100) / 100 }));
}

function saleDisplayAmount(sale: SaleEntry, client: ClientPro | undefined): number {
  if (sale.montant > 0) return sale.montant;
  const lines = saleLines(sale, client);
  return lines.reduce((a, l) => a + l.total, 0);
}

export function ProsPanel({ settings, clients, initialSales, initialYear }: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [year, setYear] = useState(initialYear);
  const [clientId, setClientId] = useState<number | 'all'>('all');
  const [sales, setSales] = useState(initialSales);
  const [loading, setLoading] = useState(false);
  const [invoiceSaleId, setInvoiceSaleId] = useState<number | null>(null);
  const [sendingId, setSendingId] = useState<number | null>(null);
  const [emailDialog, setEmailDialog] = useState<{ sale: SaleEntry; email: string; saveEmail: boolean } | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadYear = async (nextYear: number) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/ventes?from=${nextYear}-01-01&to=${nextYear}-12-31`, { cache: 'no-store' });
      const data = (await res.json()) as { ok?: boolean; sales?: SaleEntry[] };
      if (data.ok && Array.isArray(data.sales)) {
        setSales(data.sales.filter((s) => s.clientType === 'pro'));
        setYear(nextYear);
      }
    } finally {
      setLoading(false);
    }
  };

  const filtered = useMemo(
    () => sales.filter((s) => (clientId === 'all' ? true : s.clientProId === clientId)).sort((a, b) => (a.date < b.date ? 1 : -1)),
    [sales, clientId],
  );
  const totalFacture = filtered.reduce((a, s) => a + saleDisplayAmount(s, clients.find((c) => c.id === s.clientProId)), 0);
  const totalRegle = filtered
    .filter((s) => s.reglee)
    .reduce((a, s) => a + saleDisplayAmount(s, clients.find((c) => c.id === s.clientProId)), 0);
  const reste = totalFacture - totalRegle;

  useEffect(() => {
    const id = Number(searchParams.get('facture') ?? '');
    if (!Number.isInteger(id) || id <= 0 || invoiceSaleId === id) return;
    const sale = sales.find((s) => s.id === id);
    if (!sale) return;
    setInvoiceSaleId(id);
    printInvoice(sale);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, sales, invoiceSaleId]);

  useEffect(() => {
    if (!feedback) return;
    const t = setTimeout(() => setFeedback(null), 3500);
    return () => clearTimeout(t);
  }, [feedback]);

  const toggleReglee = async (sale: SaleEntry) => {
    const res = await fetch('/api/ventes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sale, reglee: !sale.reglee }),
    });
    if (res.ok) {
      setSales((prev) => prev.map((s) => (s.id === sale.id ? { ...s, reglee: !s.reglee } : s)));
      router.refresh();
    }
  };

  const printInvoice = (sale: SaleEntry) => {
    const client = clients.find((c) => c.id === sale.clientProId);
    const lines = saleLines(sale, client);
    const linesTotal = lines.reduce((a, l) => a + l.total, 0);
    const total = sale.montant > 0 ? sale.montant : linesTotal;
    const invoiceNo = sale.numeroFacture || `FAC-${sale.date.slice(0, 4)}-${String(sale.id).padStart(4, '0')}`;
    const html = `<!doctype html><html><head><meta charset="utf-8"/><title>Facture ${invoiceNo}</title>
      <style>body{font-family:Arial,sans-serif;margin:32px;color:#1f2937}h1{margin:0}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{border-bottom:1px solid #ddd;padding:8px;text-align:left}th.num,td.num{text-align:right}.muted{color:#6b7280}.total{font-size:18px;font-weight:700}.box{margin-top:16px;padding:12px;background:#f8fafc;border:1px solid #e5e7eb;border-radius:8px}@media print{.no-print{display:none}}</style></head>
      <body><div class="no-print"><button onclick="window.print()">Imprimer / PDF</button></div>
      <h1>${settings.farmName}</h1><div class="muted">${settings.tagline}</div>
      <div class="muted">${settings.adresse ?? ''}</div>
      <div class="muted">${settings.siret ? `SIRET : ${settings.siret}` : ''}</div>
      <div class="muted">${settings.tvaMention ?? ''}</div>
      <div class="box"><strong>Facture n° ${invoiceNo}</strong><br/>Date: ${formatDateLong(sale.date)}<br/>Statut: ${sale.reglee ? 'Réglée' : 'Non réglée'}<br/>Paiement: ${PAYMENT_LABELS[sale.moyen]}</div>
      <div class="box"><strong>Client professionnel</strong><br/>${(client?.nomSociete ?? sale.clientNom) || '—'}<br/>${client?.email ?? ''}</div>
      <table><thead><tr><th>Produit</th><th>N° lot</th><th class="num">Qté</th><th class="num">PU</th><th class="num">Total ligne</th></tr></thead><tbody>
      ${lines.map((l) => `<tr><td>${l.label}</td><td>${l.lot}</td><td class="num">${fmtNumber(l.qty, 0)}</td><td class="num">${fmtEur(l.pu)}</td><td class="num">${fmtEur(l.total)}</td></tr>`).join('')}
      ${lines.length === 0 ? `<tr><td colspan="5" class="muted">Aucune ligne produit détaillée (montant manuel).</td></tr>` : ''}
      </tbody></table>
      <p class="total">Total TTC: ${fmtEur(total)}</p>
      ${sale.montant <= 0 && linesTotal > 0 ? `<p class="muted">Montant recalculé depuis les lignes (le montant enregistré était à 0).</p>` : ''}
      ${sale.note ? `<p class="muted">Note: ${sale.note}</p>` : ''}
      <script>window.onload=()=>setTimeout(()=>window.print(),200)</script></body></html>`;
    const w = window.open('', '_blank');
    if (!w) return;
    w.document.write(html);
    w.document.close();
  };

  const downloadPdf = (sale: SaleEntry) => {
    window.open(`/api/pros/facture-pdf?venteId=${sale.id}`, '_blank', 'noopener,noreferrer');
  };

  const sendInvoice = async (sale: SaleEntry, email?: string, saveEmail = false) => {
    const client = clients.find((c) => c.id === sale.clientProId);
    const targetEmail = (email ?? client?.email ?? '').trim();
    if (!targetEmail) {
      setEmailDialog({ sale, email: '', saveEmail: !!client });
      return;
    }
    setSendingId(sale.id);
    try {
      const res = await fetch('/api/pros/envoyer-facture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ venteId: sale.id, emailDestinataire: targetEmail, saveEmail }),
      });
      const data = (await res.json()) as { ok?: boolean; mode?: string; mailtoUrl?: string; sale?: SaleEntry; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? 'Envoi impossible.');
      if (data.mode === 'fallback_mailto' && data.mailtoUrl) {
        window.open(data.mailtoUrl, '_blank', 'noopener,noreferrer');
        downloadPdf(sale);
        const mark = await fetch('/api/pros/envoyer-facture', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ venteId: sale.id, markSent: true }),
        });
        const marked = (await mark.json()) as { ok?: boolean; sale?: SaleEntry };
        if (marked.ok && marked.sale) setSales((prev) => prev.map((s) => (s.id === sale.id ? marked.sale! : s)));
        setFeedback('Messagerie ouverte (mailto). Le PDF a été téléchargé pour l’ajouter en pièce jointe.');
      } else if (data.sale) {
        setSales((prev) => prev.map((s) => (s.id === sale.id ? data.sale! : s)));
        setFeedback('Facture envoyée par e-mail.');
      }
      setEmailDialog(null);
      router.refresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Envoi impossible.');
    } finally {
      setSendingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2 items-end">
        <div>
          <label className="field-label">Année</label>
          <div className="flex gap-1">
            <button type="button" className="btn-secondary h-10 px-3" onClick={() => void loadYear(year - 1)}>←</button>
            <div className="h-10 min-w-24 rounded-xl border border-line bg-cream/40 px-3 grid place-items-center font-bold">{year}</div>
            <button type="button" className="btn-secondary h-10 px-3" onClick={() => void loadYear(year + 1)}>→</button>
          </div>
        </div>
        <div>
          <label className="field-label">Client professionnel</label>
          <select className="field-input min-w-56" value={clientId} onChange={(e) => setClientId(e.target.value === 'all' ? 'all' : Number(e.target.value))}>
            <option value="all">Tous les clients</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.nomSociete}</option>)}
          </select>
        </div>
        {loading ? <span className="text-[12px] text-ink-soft">Chargement…</span> : null}
        {feedback ? <span className="text-[12px] font-semibold text-brand-dark">{feedback}</span> : null}
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="card px-3.5 py-3"><div className="text-[10px] font-bold uppercase tracking-wide text-ink-soft">Total facturé</div><div className="num mt-1 text-2xl font-bold">{fmtEur(totalFacture)}</div></div>
        <div className="card px-3.5 py-3"><div className="text-[10px] font-bold uppercase tracking-wide text-ink-soft">Déjà réglé</div><div className="num mt-1 text-2xl font-bold text-olive">{fmtEur(totalRegle)}</div></div>
        <div className="card px-3.5 py-3"><div className="text-[10px] font-bold uppercase tracking-wide text-ink-soft">Reste à encaisser</div><div className="num mt-1 text-2xl font-bold text-danger">{fmtEur(reste)}</div></div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-line/70">
        <table className="w-full min-w-[980px] text-[12px]">
          <thead><tr className="border-b border-line bg-cream/60 text-left text-[10px] uppercase tracking-wide text-ink-soft"><th className="px-3 py-2">Date</th><th className="px-3 py-2">Client</th><th className="px-3 py-2">Paiement</th><th className="px-2 py-2 text-right">Montant</th><th className="px-3 py-2">Réglée</th><th className="px-3 py-2">Facture / Envoi</th></tr></thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={6} className="px-3 py-8 text-center text-ink-soft">Aucune vente pro pour cette sélection.</td></tr>
            ) : filtered.map((s) => {
              const client = clients.find((c) => c.id === s.clientProId);
              return (
                <tr key={s.id} className="border-b border-line/50 last:border-0">
                  <td className="px-3 py-2">
                    {formatDateLong(s.date)}
                    <div className="text-[10px] text-ink-soft">{s.numeroFacture ?? '—'}</div>
                    <div className="text-[10px] text-ink-soft/80">{(s.lignes ?? []).filter((l) => l.typeMouvement === 'vente' && l.numeroLot).map((l) => `${PRODUCT_LABELS[l.produit].slice(0, 3)} ${l.numeroLot}`).join(' · ')}</div>
                  </td>
                  <td className="px-3 py-2 font-semibold">{client?.nomSociete ?? s.clientNom ?? '—'}<div className="text-[10px] font-normal text-ink-soft">{client?.email || 'Pas d’e-mail'}</div></td>
                  <td className="px-3 py-2">{PAYMENT_LABELS[s.moyen]}</td>
                  <td className="num px-2 py-2 text-right font-bold">{fmtEur(saleDisplayAmount(s, client))}</td>
                  <td className="px-3 py-2">
                    <label className="inline-flex items-center gap-2"><input type="checkbox" checked={s.reglee} onChange={() => void toggleReglee(s)} /> <span>{s.reglee ? 'Oui' : 'Non'}</span></label>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1.5">
                      <button type="button" className="btn-secondary h-8 px-2.5 text-[11px]" onClick={() => printInvoice(s)}>Aperçu</button>
                      <button type="button" className="btn-secondary h-8 px-2.5 text-[11px]" onClick={() => downloadPdf(s)}>Télécharger PDF</button>
                      <button type="button" className="btn-primary h-8 px-2.5 text-[11px]" disabled={sendingId === s.id} onClick={() => void sendInvoice(s)}>{sendingId === s.id ? 'Envoi…' : 'Envoyer par e-mail'}</button>
                    </div>
                    {s.factureEnvoyeeAt ? <div className="mt-1 text-[10px] font-semibold text-olive">Envoyée le {formatDateLong(s.factureEnvoyeeAt.slice(0, 10))}</div> : <div className="mt-1 text-[10px] text-ink-soft/70">Non envoyée</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {emailDialog ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-2xl border border-line bg-white p-4 shadow-xl">
            <h3 className="text-sm font-bold text-ink">Envoyer la facture par e-mail</h3>
            <p className="mt-1 text-[12px] text-ink-soft">Aucune adresse e-mail enregistrée pour ce client. Saisissez un destinataire.</p>
            <label className="mt-3 block">
              <span className="field-label">Adresse e-mail</span>
              <input type="email" className="field-input" value={emailDialog.email} onChange={(e) => setEmailDialog((d) => d ? { ...d, email: e.target.value } : d)} placeholder="client@societe.fr" />
            </label>
            {clients.find((c) => c.id === emailDialog.sale.clientProId) ? (
              <label className="mt-2 flex items-center gap-2 text-[12px] text-ink-soft">
                <input type="checkbox" checked={emailDialog.saveEmail} onChange={(e) => setEmailDialog((d) => d ? { ...d, saveEmail: e.target.checked } : d)} />
                Enregistrer cet e-mail sur la fiche client pro
              </label>
            ) : null}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="btn-secondary h-9 px-3 text-[12px]" onClick={() => setEmailDialog(null)}>Annuler</button>
              <button type="button" className="btn-primary h-9 px-3 text-[12px]" onClick={() => void sendInvoice(emailDialog.sale, emailDialog.email, emailDialog.saveEmail)}>Envoyer</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
