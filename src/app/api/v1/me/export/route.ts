import { handleApi, userRouteLimited } from '@/server/api';
import { requireUser } from '@/server/auth';
import { todayISO } from '@/lib/dates';
import { exportPersonalData } from '@/server/services/personal-export';
import { personalExportFilename } from '@/server/domain/personal-export';

// Constat R3 : export consolidé des données de la personne connectée.
// Aucun paramètre n'est lu : le titulaire est toujours la session.
// Budget dédié, en plus du budget API global : un export relit tout
// l'historique du compte.
const PERSONAL_EXPORT_LIMIT = 5;
const PERSONAL_EXPORT_WINDOW_MS = 15 * 60_000;

export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const limited = userRouteLimited(req, 'personal-export', user.id, PERSONAL_EXPORT_LIMIT, PERSONAL_EXPORT_WINDOW_MS,
    'Vous avez déjà demandé plusieurs exports de vos données. Réessayez dans quelques minutes.');
  if (limited) return limited;
  const document = await exportPersonalData(user);
  return new Response(`${JSON.stringify(document, null, 2)}\n`, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${personalExportFilename(todayISO(user.timezone))}"`,
      'Cache-Control': 'no-store',
    },
  });
});
