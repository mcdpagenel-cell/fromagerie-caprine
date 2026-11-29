import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { deleteClientPro, listClientsPros, saveClientPro } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireApiAuth();
    return NextResponse.json({ ok: true, clients: await listClientsPros() });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/clients-pros', err);
    return NextResponse.json({ ok: false, error: 'Lecture impossible.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    await requireApiAuth();
    const body = (await request.json()) as Record<string, unknown>;
    const client = await saveClientPro(body);
    return NextResponse.json({ ok: true, client });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('POST /api/clients-pros', err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Enregistrement impossible.' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: Request) {
  try {
    await requireApiAuth();
    const { searchParams } = new URL(request.url);
    const id = Number(searchParams.get('id') ?? '');
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: 'Identifiant invalide.' }, { status: 400 });
    }
    await deleteClientPro(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('DELETE /api/clients-pros', err);
    return NextResponse.json({ ok: false, error: 'Suppression impossible.' }, { status: 500 });
  }
}
