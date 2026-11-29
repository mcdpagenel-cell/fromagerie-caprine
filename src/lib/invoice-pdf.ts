import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';

import { fmtEur, fmtNumber, formatDateLong } from '@/lib/format';
import { PAYMENT_LABELS, PRODUCT_LABELS, type ClientPro, type SaleEntry, type Settings } from '@/lib/types';

export type InvoiceLine = {
  label: string;
  lot: string;
  qty: number;
  pu: number;
  total: number;
};

function sanitizeText(value: string): string {
  const normalized = value
    .replace(/\u202f/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .normalize('NFKC');
  // Standard PDF fonts use WinAnsi; replace unsupported chars to avoid runtime errors.
  let out = '';
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 10 || code === 13 || code === 9) { out += ' '; continue; }
    if (code >= 32 && code <= 126) { out += ch; continue; }
    if ((code >= 160 && code <= 255) && code !== 173) { out += ch; continue; }
    if (code === 8364) { out += 'EUR'; continue; }
    const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (/^[\x20-\x7E\u00A0-\u00FF]$/.test(stripped)) out += stripped;
    else out += '?';
  }
  return out;
}

function asMoney(value: number): string {
  return sanitizeText(fmtEur(value));
}

export function getInvoiceLines(sale: SaleEntry, client?: ClientPro | null): InvoiceLine[] {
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

export function invoiceNumber(sale: SaleEntry): string {
  return sale.numeroFacture ?? `FAC-${sale.date.slice(0, 4)}-${String(sale.id).padStart(4, '0')}`;
}

export function invoiceFilename(sale: SaleEntry, clientName: string): string {
  const num = invoiceNumber(sale).replace(/[^A-Za-z0-9_-]+/g, '-');
  const name = sanitizeText(clientName || 'client-pro')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'client-pro';
  return `Facture-${num}-${name}.pdf`;
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = sanitizeText(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let line = words[0];
  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${line} ${words[i]}`;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) line = candidate;
    else {
      lines.push(line);
      line = words[i];
    }
  }
  lines.push(line);
  return lines;
}

export async function generateInvoicePdf(args: {
  sale: SaleEntry;
  client: ClientPro | null;
  settings: Settings;
}): Promise<Uint8Array> {
  const { sale, client, settings } = args;
  const lines = getInvoiceLines(sale, client);
  const doc = await PDFDocument.create();
  let page = doc.addPage([595.28, 841.89]); // A4
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const { width, height } = page.getSize();
  const margin = 42;
  let y = height - margin;

  const draw = (text: string, x: number, yy: number, opts?: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb> }) => {
    page.drawText(sanitizeText(text), {
      x,
      y: yy,
      size: opts?.size ?? 10,
      font: opts?.font ?? font,
      color: opts?.color ?? rgb(0.12, 0.12, 0.12),
    });
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < margin + 60) {
      page = doc.addPage([595.28, 841.89]);
      y = height - margin;
    }
  };

  const invNum = invoiceNumber(sale);
  draw(settings.farmName || 'Fromagerie', margin, y, { size: 18, font: bold, color: rgb(0.45, 0.27, 0.14) });
  y -= 18;
  if (settings.tagline) {
    draw(settings.tagline, margin, y, { size: 10, color: rgb(0.35, 0.35, 0.35) });
    y -= 14;
  }
  const identity = [settings.adresse, settings.siret ? `SIRET : ${settings.siret}` : ''].filter(Boolean);
  for (const line of identity) {
    for (const wrapped of wrapText(line, font, 9, 260)) {
      draw(wrapped, margin, y, { size: 9, color: rgb(0.35, 0.35, 0.35) });
      y -= 12;
    }
  }

  const rightX = width - margin - 180;
  let ry = height - margin;
  draw('FACTURE', rightX, ry, { size: 20, font: bold, color: rgb(0.45, 0.27, 0.14) }); ry -= 22;
  draw(`N° ${invNum}`, rightX, ry, { size: 10, font: bold }); ry -= 14;
  draw(`Date : ${sanitizeText(formatDateLong(sale.date))}`, rightX, ry, { size: 9 }); ry -= 13;
  draw(`Statut : ${sale.reglee ? 'Réglée' : 'En attente de règlement'}`, rightX, ry, { size: 9, color: sale.reglee ? rgb(0.2, 0.45, 0.2) : rgb(0.7, 0.2, 0.2) }); ry -= 13;
  draw(`Paiement : ${PAYMENT_LABELS[sale.moyen] ?? sale.moyen}`, rightX, ry, { size: 9 }); ry -= 13;

  y = Math.min(y, ry) - 14;
  page.drawLine({ start: { x: margin, y: y + 6 }, end: { x: width - margin, y: y + 6 }, thickness: 1, color: rgb(0.85, 0.8, 0.75) });

  draw('Destinataire', margin, y - 8, { size: 9, font: bold, color: rgb(0.4, 0.4, 0.4) });
  y -= 24;
  draw(client?.nomSociete ?? sale.clientNom ?? 'Client professionnel', margin, y, { size: 12, font: bold });
  y -= 14;
  if (client?.email) {
    draw(client.email, margin, y, { size: 9, color: rgb(0.35, 0.35, 0.35) });
    y -= 14;
  }

  y -= 8;
  const tableX = margin;
  const cols = [tableX, tableX + 170, tableX + 270, tableX + 330, tableX + 410];
  const tableWidth = width - margin * 2;
  const headerH = 22;
  ensureSpace(100);
  page.drawRectangle({ x: tableX, y: y - headerH + 6, width: tableWidth, height: headerH, color: rgb(0.96, 0.93, 0.89) });
  draw('Produit', cols[0] + 4, y - 8, { size: 9, font: bold });
  draw('N° lot', cols[1] + 4, y - 8, { size: 9, font: bold });
  draw('Qté', cols[2] + 4, y - 8, { size: 9, font: bold });
  draw('PU (€)', cols[3] + 4, y - 8, { size: 9, font: bold });
  draw('Total (€)', cols[4] + 4, y - 8, { size: 9, font: bold });
  y -= headerH + 2;

  const rowH = 20;
  if (lines.length === 0) {
    ensureSpace(rowH + 10);
    draw('Aucune ligne produit détaillée (montant manuel).', cols[0] + 4, y - 8, { size: 9, color: rgb(0.4, 0.4, 0.4) });
    y -= rowH;
  } else {
    for (const l of lines) {
      ensureSpace(rowH + 10);
      page.drawLine({ start: { x: tableX, y: y - rowH + 6 }, end: { x: tableX + tableWidth, y: y - rowH + 6 }, thickness: 0.5, color: rgb(0.88, 0.84, 0.8) });
      const productLines = wrapText(l.label, font, 9, 160);
      draw(productLines[0] ?? l.label, cols[0] + 4, y - 8, { size: 9 });
      draw(l.lot || '—', cols[1] + 4, y - 8, { size: 9 });
      draw(fmtNumber(l.qty, 0), cols[2] + 4, y - 8, { size: 9 });
      draw(asMoney(l.pu).replace(' €', ''), cols[3] + 4, y - 8, { size: 9 });
      draw(asMoney(l.total).replace(' €', ''), cols[4] + 4, y - 8, { size: 9, font: bold });
      y -= rowH;
    }
  }

  ensureSpace(80);
  y -= 8;
  page.drawLine({ start: { x: width - margin - 180, y: y + 10 }, end: { x: width - margin, y: y + 10 }, thickness: 1, color: rgb(0.85, 0.8, 0.75) });
  draw('Total TTC', width - margin - 180, y - 6, { size: 11, font: bold });
  draw(asMoney(sale.montant), width - margin - 70, y - 6, { size: 11, font: bold, color: rgb(0.45, 0.27, 0.14) });
  y -= 28;

  if (sale.note) {
    ensureSpace(30);
    draw('Note :', margin, y, { size: 9, font: bold });
    y -= 13;
    for (const wrapped of wrapText(sale.note, font, 9, width - margin * 2)) {
      ensureSpace(14);
      draw(wrapped, margin, y, { size: 9, color: rgb(0.3, 0.3, 0.3) });
      y -= 12;
    }
    y -= 4;
  }

  const tvaMention = settings.tvaMention?.trim() || 'TVA non applicable, art. 293 B du CGI';
  const footerY = margin;
  page.drawLine({ start: { x: margin, y: footerY + 24 }, end: { x: width - margin, y: footerY + 24 }, thickness: 0.5, color: rgb(0.85, 0.8, 0.75) });
  draw(tvaMention, margin, footerY + 12, { size: 8, color: rgb(0.4, 0.4, 0.4) });
  draw(sanitizeText(`${settings.farmName} - Facture ${invNum}`), margin, footerY, { size: 8, color: rgb(0.5, 0.5, 0.5) });

  return doc.save();
}
