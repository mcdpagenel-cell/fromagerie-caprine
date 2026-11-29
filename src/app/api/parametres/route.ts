import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { clearAllData, resetDemoData, saveSettings } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    await requireApiAuth();
    const body = (await request.json()) as Record<string, unknown>;

    if (body.action === 'reset-demo') {
      await resetDemoData();
      return Response.json({ ok: true });
    }
    if (body.action === 'clear') {
      await clearAllData();
      return Response.json({ ok: true });
    }

    const settings = await saveSettings({
      farmName: typeof body.farmName === 'string' ? body.farmName : undefined,
      tagline: typeof body.tagline === 'string' ? body.tagline : undefined,
      openingDate: typeof body.openingDate === 'string' ? body.openingDate : undefined,
      openingStock:
        body.openingStock && typeof body.openingStock === 'object'
          ? (body.openingStock as Record<string, number>)
          : undefined,
      prixStandard:
        body.prixStandard && typeof body.prixStandard === 'object'
          ? (body.prixStandard as Record<string, number>)
          : undefined,
      numeroLot: typeof body.numeroLot === 'string' ? body.numeroLot : undefined,
      siret: typeof body.siret === 'string' ? body.siret : undefined,
      adresse: typeof body.adresse === 'string' ? body.adresse : undefined,
      tvaMention: typeof body.tvaMention === 'string' ? body.tvaMention : undefined,
    });
    return Response.json({ ok: true, settings });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('POST /api/parametres', err);
    return Response.json({ ok: false, error: 'Enregistrement impossible.' }, { status: 500 });
  }
}
