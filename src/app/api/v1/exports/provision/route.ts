import { requireFeatureEnabled } from '@/server/services/feature-configuration';
import { db } from '@/server/db';
import { handleApi } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { provisionRows } from '@/server/domain/provision-export';
import { isValidISODate, todayISO } from '@/lib/dates';
import { DomainError } from '@/server/services/errors';
import { audit } from '@/server/services/audit';
import { requirePermission } from '@/server/acl/engine';

export const GET = handleApi(async (req) => {
  const user = await requirePermission('export.all');
  await requireFeatureEnabled(db, user.organizationId, 'exports');

  const url = new URL(req.url);
  const asOf = url.searchParams.get('asOf') ?? todayISO();
  if (!isValidISODate(asOf)) throw new DomainError('invalid_as_of', 'Indiquez la date d’arrêté au format AAAA-MM-JJ.', 400);

  // Tous les exercices : après une clôture, un arrêté au 31/12 doit encore
  // voir l'exercice clos ; les écritures postérieures à l'arrêté sont ignorées.
  const accounts = await db.leaveBalanceAccount.findMany({
    where: {
      user: { organizationId: user.organizationId, status: 'ACTIVE' },
      leaveType: { organizationId: user.organizationId, requiresBalance: true },
    },
    select: {
      user: { select: { id: true, email: true, firstName: true, lastName: true } },
      leaveType: { select: { id: true, label: true, code: true } },
      transactions: { where: { effectiveDate: { lte: asOf }, type: { notIn: ['RESERVATION', 'RESERVATION_RELEASE'] } }, select: { type: true, quantity: true } },
    },
  });
  const rows = provisionRows(accounts, asOf);

  const totalEntitled = rows.reduce((sum, r) => sum + Number(r[5]), 0);
  const totalAvailable = rows.reduce((sum, r) => sum + Number(r[9]), 0);

  const allRows = [
    ...rows,
    [],
    ['TOTAL', '', '', '', asOf, totalEntitled.toFixed(2), '', '', '', totalAvailable.toFixed(2)],
  ];

  await audit({
    organizationId: user.organizationId, actorId: user.id,
    action: 'export.provision', subjectType: 'export',
    data: { asOf, count: rows.length, totalEntitled, totalAvailable },
  });

  return csvResponse(
    `tempo-provision-${asOf}.csv`,
    buildCsv(
      ['Email', 'Collaborateur', 'Code', 'Type', 'Date arrêté', 'Droits acquis', 'Ajustements', 'Réservé', 'Consommé', 'Provision (disponible)'],
      allRows,
    ),
  );
});
