import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { generateInvoicePdf, invoiceFilename } from '@/lib/invoice-pdf';
import { getClientProById, getSaleById, getSettings } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    await requireApiAuth();
    const { searchParams } = new URL(request.url);
    const venteId = Number(searchParams.get('venteId') ?? '');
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
    const pdf = await generateInvoicePdf({ sale, client, settings });
    const filename = invoiceFilename(sale, client?.nomSociete ?? sale.clientNom);
    return new Response(Buffer.from(pdf), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/pros/facture-pdf', err);
    return NextResponse.json({ ok: false, error: 'Génération PDF impossible.' }, { status: 500 });
  }
}
