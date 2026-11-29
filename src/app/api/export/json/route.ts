import { apiAuthErrorResponse, requireApiAuth } from '@/lib/auth';
import { backupFilename, backupJson } from '@/lib/repo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await requireApiAuth();
    const json = await backupJson();
    return new Response(json, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${backupFilename()}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    const authError = apiAuthErrorResponse(err);
    if (authError) return authError;
    console.error('GET /api/export/json', err);
    return new Response('Export impossible.', { status: 500 });
  }
}
