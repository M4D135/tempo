import { requireUser } from '@/server/auth';
import { handleApi, userRouteLimited } from '@/server/api';
import { generateCalendarVisualSnapshot, recordCalendarVisualDownload } from '@/server/services/calendar-visual-export';
import { parseVisualExportDownload, parseVisualExportQuery } from '@/server/domain/calendar-visual-export';
import { DomainError } from '@/server/services/errors';

// GET : données de l'aperçu (mêmes droits et filtres que l'écran), sans trace.
export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const limited = userRouteLimited(req, 'calendar-visual', user.id, 10, 60_000, 'Patientez un instant avant un nouvel export.');
  if (limited) return limited;

  const parsed = parseVisualExportQuery(new URL(req.url).searchParams);
  if (!parsed.ok) throw new DomainError(parsed.code, parsed.message, 400);

  const snapshot = await generateCalendarVisualSnapshot(user, parsed.params);
  return Response.json(snapshot, {
    headers: {
      'Cache-Control': 'no-store',
    },
  });
});

// POST : trace du téléchargement effectif, après génération du fichier.
export const POST = handleApi(async (req) => {
  const user = await requireUser();
  const limited = userRouteLimited(req, 'calendar-visual-download', user.id, 20, 60_000, 'Patientez un instant avant un nouveau téléchargement.');
  if (limited) return limited;

  const body: unknown = await req.json().catch(() => null);
  const parsed = parseVisualExportDownload(body);
  if (!parsed.ok) throw new DomainError('invalid_download', parsed.message, 400);

  await recordCalendarVisualDownload(user, parsed.value);
  return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
});
