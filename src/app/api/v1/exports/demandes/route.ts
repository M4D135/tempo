import { requireFeatureEnabled } from '@/server/services/feature-configuration';
import { db } from '@/server/db';
import { requireUser, AuthError } from '@/server/auth';
import { handleApi, problem } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { audit } from '@/server/services/audit';
import { checkPermission } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import { buildRequestsInterchangeCsv, CSV_EXPORT_MAX_ROWS, parseExportPeriod } from '@/server/domain/request-interchange';

const STATUS_FR: Record<string, string> = {
  DRAFT: 'Brouillon', PENDING: 'En pré-validation', CHANGES_REQUESTED: 'Modifications demandées',
  APPROVED: 'Pré-validée', REJECTED: 'Non pré-validée', CANCELLATION_PENDING: 'Annulation demandée', CANCELLED: 'Annulée',
};

export const GET = handleApi(async (req) => {
  const user = await requireUser();
  await requireFeatureEnabled(db, user.organizationId, 'exports');
  const params = new URL(req.url).searchParams;
  const scope = params.get('scope') ?? 'me';
  const format = params.get('format') ?? 'legacy';
  const period = parseExportPeriod(params, true);
  if (!['me', 'org'].includes(scope) || !['legacy', 'interop-v1'].includes(format) || !period) {
    return problem(400, 'Export invalide', 'Vérifiez le format, le périmètre et les dates de début et de fin.', 'export_query_invalid');
  }
  const isAdminExport = scope === 'org';
  if (isAdminExport && !(await checkPermission(user.id, 'export.all'))) {
    throw new AuthError(403, 'Export global réservé à l’administration.');
  }
  const interop = format === 'interop-v1';
  const requests = await db.leaveRequest.findMany({
    where: {
      organizationId: user.organizationId,
      user: { organizationId: user.organizationId },
      leaveType: { organizationId: user.organizationId },
      ...(isAdminExport ? {} : { userId: user.id }),
      // Constat L14 : une demande sort sur toute période qu'elle chevauche.
      ...(period.to ? { startDate: { lte: period.to } } : {}),
      ...(period.from ? { endDate: { gte: period.from } } : {}),
    },
    orderBy: [{ startDate: 'desc' }, { id: 'asc' }],
    select: {
      id: true, userId: true, startDate: true, endDate: true, startPart: true, endPart: true,
      chargedQuantity: true, status: true, version: true, submittedAt: true, updatedAt: true,
      // Le commentaire historique personnel reste disponible ; jamais en échange.
      publicComment: !interop && !isAdminExport,
      user: { select: { email: true, firstName: true, lastName: true, timezone: true } },
      leaveType: { select: { label: true, code: true } },
    },
    take: CSV_EXPORT_MAX_ROWS + 1,
  });
  if (requests.length > CSV_EXPORT_MAX_ROWS) {
    return problem(413, 'Export trop volumineux',
      'Plus de 10 000 demandes correspondent au filtre. Aucun fichier partiel n’a été créé. Réduisez la période puis relancez l’export.',
      'export_too_large');
  }
  const csv = interop ? buildRequestsInterchangeCsv(requests.map((r) => ({
    id: r.id, userId: r.userId, userEmail: r.user.email, userFirstName: r.user.firstName,
    userLastName: r.user.lastName, leaveTypeCode: r.leaveType.code,
    startDate: r.startDate, startPart: r.startPart, endDate: r.endDate, endPart: r.endPart,
    chargedDays: Number(r.chargedQuantity), status: r.status, version: r.version,
    submittedAtUtc: r.submittedAt?.toISOString() ?? '', updatedAtUtc: r.updatedAt.toISOString(),
  }))) : buildCsv(
    ['Email', 'Collaborateur', 'Type', 'Début', 'Fin', 'Jours décomptés', 'État', 'Soumise le', 'Commentaire'],
    requests.map((r) => [
      r.user.email, `${r.user.firstName} ${r.user.lastName}`, r.leaveType.label,
      r.startDate, r.endDate, Number(r.chargedQuantity).toLocaleString('fr-FR'),
      STATUS_FR[r.status] ?? r.status, r.submittedAt ? todayISO(r.user.timezone, r.submittedAt) : '',
      isAdminExport ? '' : r.publicComment ?? '',
    ]),
  );
  await audit({
    organizationId: user.organizationId, actorId: user.id,
    action: 'export.requests', subjectType: 'export',
    data: { scope, format, count: requests.length, from: period.from ?? null, to: period.to ?? null },
  });
  const suffix = params.get('annee') ? `-${params.get('annee')}` : '';
  return csvResponse(
    `tempo-demandes${isAdminExport ? '' : '-personnelles'}${interop ? '-interop-v1' : ''}${suffix}.csv`, csv,
  );
});
