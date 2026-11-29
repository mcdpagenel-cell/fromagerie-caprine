import { NextResponse } from 'next/server';

import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { listLotStockRemaining } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireApiAuth();
    const lots = await listLotStockRemaining();
    return NextResponse.json({ ok: true, lots });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/lots', err);
    return NextResponse.json({ ok: false, error: 'Lecture impossible.' }, { status: 500 });
  }
}
