import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { deleteDay, getDay, saveDay } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function POST(request: Request) {
  try {
    await requireApiAuth();
    const body = (await request.json()) as Record<string, unknown>;
    const date = String(body.date ?? '');
    if (!DATE_RE.test(date)) {
      return NextResponse.json({ ok: false, error: 'Date invalide.' }, { status: 400 });
    }
    const expectedUpdatedAt =
      typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt.length > 0
        ? body.expectedUpdatedAt
        : null;
    const result = await saveDay(date, body, expectedUpdatedAt);

    if (!result.ok) {
      return NextResponse.json(
        {
          ok: false,
          conflict: true,
          error: result.entry
            ? 'Cette journée a été modifiée par un autre utilisateur.'
            : 'Cette journée a été supprimée par un autre utilisateur.',
          entry: result.entry,
        },
        { status: 409 },
      );
    }

    return NextResponse.json({ ok: true, entry: result.entry });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('POST /api/jour', err);
    return NextResponse.json({ ok: false, error: 'Enregistrement impossible.' }, { status: 500 });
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
    const expectedUpdatedAt = searchParams.get('updatedAt');
    const result = await deleteDay(date, expectedUpdatedAt || null);

    if (!result.ok) {
      return NextResponse.json(
        {
          ok: false,
          conflict: true,
          error: 'Cette journée a été modifiée par un autre utilisateur.',
          entry: result.entry,
        },
        { status: 409 },
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('DELETE /api/jour', err);
    return NextResponse.json({ ok: false, error: 'Suppression impossible.' }, { status: 500 });
  }
}

export async function GET(request: Request) {
  try {
    await requireApiAuth();
    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date') ?? '';
    if (!DATE_RE.test(date)) {
      return NextResponse.json({ ok: false, error: 'Date invalide.' }, { status: 400 });
    }
    return NextResponse.json({ ok: true, entry: await getDay(date) });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/jour', err);
    return NextResponse.json({ ok: false, error: 'Lecture impossible.' }, { status: 500 });
  }
}
