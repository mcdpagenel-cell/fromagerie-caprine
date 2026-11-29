import { backupFilename, backupJson } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function authorized(request: Request): boolean {
  const secret = (process.env.CRON_SECRET || process.env.BACKUP_CRON_SECRET || '').trim();
  if (!secret) return false;
  const auth = request.headers.get('authorization') ?? '';
  if (auth === `Bearer ${secret}`) return true;
  const url = new URL(request.url);
  return url.searchParams.get('secret') === secret;
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return new Response('Non autorisé.', { status: 401 });
  }

  try {
    const json = await backupJson();
    const filename = backupFilename();

    const webhook = (process.env.BACKUP_WEBHOOK_URL || '').trim();
    if (webhook) {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Backup-Filename': filename,
        },
        body: json,
      });
      if (!res.ok) {
        return Response.json(
          { ok: false, error: `Webhook backup échoué (${res.status}).` },
          { status: 502 },
        );
      }
      return Response.json({ ok: true, filename, webhook: true });
    }

    return new Response(json, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('GET /api/cron/sauvegarde', err);
    return Response.json({ ok: false, error: 'Sauvegarde automatique impossible.' }, { status: 500 });
  }
}
