import nodemailer from 'nodemailer';
import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { generateInvoicePdf, getInvoiceLines, invoiceFilename, invoiceNumber } from '@/lib/invoice-pdf';
import { getClientProById, getSaleById, getSettings, markFactureEnvoyee, saveClientPro } from '@/lib/repo';
import { PAYMENT_LABELS, type ClientPro, type SaleEntry, type Settings } from '@/lib/types';
import { fmtEur, formatDateLong } from '@/lib/format';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

function buildMessage(sale: SaleEntry, client: ClientPro | null, settings: Settings) {
  const inv = invoiceNumber(sale);
  const lines = getInvoiceLines(sale, client);
  const subject = `Facture ${inv} - ${settings.farmName}`;
  const detail = lines.length
    ? lines.map((l) => `- ${l.label} | Lot ${l.lot} | Qté ${l.qty} | PU ${fmtEur(l.pu)} | Total ${fmtEur(l.total)}`).join('\n')
    : '- Montant manuel (aucune ligne produit détaillée)';
  const text = [
    `Bonjour ${client?.nomSociete ?? sale.clientNom ?? ''},`,
    '',
    `Veuillez trouver ci-joint la facture ${inv} du ${formatDateLong(sale.date)}.`,
    '',
    'Détail :',
    detail,
    '',
    `Total TTC : ${fmtEur(sale.montant)}`,
    `Statut : ${sale.reglee ? 'Réglée' : 'En attente de règlement'}`,
    `Moyen de paiement : ${PAYMENT_LABELS[sale.moyen] ?? sale.moyen}`,
    sale.note ? `Note : ${sale.note}` : null,
    '',
    settings.farmName,
    settings.adresse || null,
    settings.siret ? `SIRET : ${settings.siret}` : null,
    settings.tvaMention || null,
  ].filter(Boolean).join('\n');
  return { subject, text };
}

async function sendWithResend(args: { to: string; subject: string; text: string; pdf: Uint8Array; filename: string }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const from = process.env.RESEND_FROM || process.env.SMTP_FROM || 'facturation@localhost';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [args.to],
      subject: args.subject,
      text: args.text,
      attachments: [{ filename: args.filename, content: Buffer.from(args.pdf).toString('base64') }],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Envoi Resend impossible (${res.status}) ${body.slice(0, 200)}`);
  }
  return true;
}

async function sendWithSmtp(args: { to: string; subject: string; text: string; pdf: Uint8Array; filename: string }) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM;
  const port = Number(process.env.SMTP_PORT ?? 587);
  if (!host || !user || !pass || !from) return false;
  const transporter = nodemailer.createTransport({
    host,
    port: Number.isFinite(port) ? port : 587,
    secure: String(process.env.SMTP_SECURE ?? '').toLowerCase() === 'true' || port === 465,
    auth: { user, pass },
  });
  await transporter.sendMail({
    from,
    to: args.to,
    subject: args.subject,
    text: args.text,
    attachments: [{ filename: args.filename, content: Buffer.from(args.pdf), contentType: 'application/pdf' }],
  });
  return true;
}

export async function POST(request: Request) {
  try {
    await requireApiAuth();
    const body = (await request.json().catch(() => ({}))) as {
      venteId?: unknown;
      emailDestinataire?: unknown;
      saveEmail?: unknown;
      markSent?: unknown;
    };
    const venteId = Number(body.venteId ?? 0);
    if (!Number.isInteger(venteId) || venteId <= 0) {
      return NextResponse.json({ ok: false, error: 'Identifiant de vente invalide.' }, { status: 400 });
    }
    const sale = await getSaleById(venteId);
    if (!sale || sale.clientType !== 'pro') {
      return NextResponse.json({ ok: false, error: 'Facture pro introuvable.' }, { status: 404 });
    }
    const [settings, client] = await Promise.all([
      getSettings(),
      sale.clientProId ? getClientProById(sale.clientProId) : Promise.resolve(null),
    ]);

    const requestedEmail = typeof body.emailDestinataire === 'string' ? body.emailDestinataire.trim() : '';
    const to = requestedEmail || client?.email?.trim() || '';
    if (!to || !isEmail(to)) {
      return NextResponse.json({ ok: false, error: 'Adresse e-mail destinataire invalide ou manquante.' }, { status: 400 });
    }

    if (body.saveEmail === true && client && requestedEmail && requestedEmail !== client.email) {
      await saveClientPro({ ...client, id: client.id, email: requestedEmail });
    }

    const { subject, text } = buildMessage(sale, client, settings);
    const pdf = await generateInvoicePdf({ sale, client, settings });
    const filename = invoiceFilename(sale, client?.nomSociete ?? sale.clientNom);

    if (body.markSent === true) {
      const updated = await markFactureEnvoyee(sale.id);
      return NextResponse.json({ ok: true, mode: 'marked', sale: updated });
    }

    const sentResend = await sendWithResend({ to, subject, text, pdf, filename });
    const sentSmtp = !sentResend ? await sendWithSmtp({ to, subject, text, pdf, filename }) : false;
    if (sentResend || sentSmtp) {
      const updated = await markFactureEnvoyee(sale.id);
      return NextResponse.json({ ok: true, mode: sentResend ? 'resend' : 'smtp', sale: updated });
    }

    const mailtoUrl = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
    return NextResponse.json({ ok: true, mode: 'fallback_mailto', mailtoUrl, subject, text, filename });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('POST /api/pros/envoyer-facture', err);
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : 'Envoi impossible.' }, { status: 500 });
  }
}
