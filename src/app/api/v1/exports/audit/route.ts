import { db } from '@/server/db';
import { handleApi, problem } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { requirePermission } from '@/server/acl/engine';
import { CSV_EXPORT_MAX_ROWS, parseExportPeriod } from '@/server/domain/request-interchange';
import { audit } from '@/server/services/audit';

export const GET = handleApi(async (req) => {
  const user = await requirePermission('audit.view');
  const period = parseExportPeriod(new URL(req.url).searchParams);
  if (!period) return problem(400, 'Période invalide', 'Vérifiez les dates de début et de fin.', 'export_query_invalid');
  const events = await db.auditEvent.findMany({
    where: { organizationId: user.organizationId,
      ...((period.from || period.to) ? { createdAt: {
        gte: period.from ? new Date(`${period.from}T00:00:00.000Z`) : undefined,
        lte: period.to ? new Date(`${period.to}T23:59:59.999Z`) : undefined,
      } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: { createdAt: true, actorId: true, action: true, subjectType: true, subjectId: true, data: true },
    take: CSV_EXPORT_MAX_ROWS + 1,
  });
  if (events.length > CSV_EXPORT_MAX_ROWS) {
    return problem(413, 'Export trop volumineux',
      'Plus de 10 000 événements correspondent au filtre. Aucun fichier partiel n’a été créé. Réduisez la période du journal puis relancez l’export.',
      'export_too_large');
  }
  const actorIds = [...new Set(events.map((e) => e.actorId).filter((x): x is string => !!x))];
  const actors = await db.user.findMany({
    where: { organizationId: user.organizationId, id: { in: actorIds } },
    select: { id: true, email: true },
  });
  const actorEmail = new Map(actors.map((a) => [a.id, a.email]));
  const rows = events.map((e) => [
    e.createdAt.toISOString(), e.actorId ? actorEmail.get(e.actorId) ?? e.actorId : 'système',
    e.action, e.subjectType, e.subjectId ?? '', JSON.stringify(e.data),
  ]);
  await audit({ organizationId: user.organizationId, actorId: user.id,
    action: 'export.audit', subjectType: 'export',
    data: { count: rows.length, from: period.from ?? null, to: period.to ?? null } });
  return csvResponse('tempo-audit.csv', buildCsv(['Horodatage UTC', 'Acteur', 'Action', 'Objet', 'Identifiant', 'Détails'], rows));
});
