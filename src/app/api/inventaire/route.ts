import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { deleteInventory, getInventory, listInventories, saveInventory } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: Request) {
  try {
    await requireApiAuth();
    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date') ?? '';
    if (date) {
      if (!DATE_RE.test(date)) {
        return NextResponse.json({ ok: false, error: 'Date invalide.' }, { status: 400 });
      }
      const inventory = await getInventory(date);
      return NextResponse.json({ ok: true, inventory });
    }
    const inventories = await listInventories(50);
    return NextResponse.json({ ok: true, inventories });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/inventaire', err);
    return NextResponse.json({ ok: false, error: 'Lecture impossible.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    await requireApiAuth();
    const body = (await request.json()) as Record<string, unknown>;
    const inventory = await saveInventory({
      date: body.date,
      stock: (body.stock ?? {}) as Record<string, number>,
      note: body.note,
    });
    return NextResponse.json({ ok: true, inventory });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('POST /api/inventaire', err);
    const message = err instanceof Error ? err.message : 'Enregistrement impossible.';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    await requireApiAuth();
    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date') ?? '';
    if (!DATE_RE.test(date)) {
      return NextResponse.json({ ok: false, error: 'Date invalide.' }, { status: 400 });
    }
    const ok = await deleteInventory(date);
    if (!ok) {
      return NextResponse.json({ ok: false, error: 'Inventaire introuvable.' }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('DELETE /api/inventaire', err);
    return NextResponse.json({ ok: false, error: 'Suppression impossible.' }, { status: 500 });
  }
}
