import { requireUser } from '@/server/auth';
import { handleApi, problem } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { AttendanceError } from '@/server/domain/attendance';
import { CSV_EXPORT_MAX_ROWS } from '@/server/domain/request-interchange';
import { getOwnAttendanceStatement } from '@/server/services/attendance-export';
import { ATTENDANCE_STATEMENT_DAY_HEADERS, attendanceStatementDayCells } from '@/server/services/attendance-statement-csv';
import { audit } from '@/server/services/audit';

/**
 * Rapport H §8 : décompte de pointage de la personne connectée (« soi-même »).
 * Seules la date de début et la date de fin sont lues : aucun identifiant de
 * personne, d'équipe ni d'organisation ne vient du client.
 */
export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const params = new URL(req.url).searchParams;
  const statement = await getOwnAttendanceStatement(user, { from: params.get('from') ?? undefined, to: params.get('to') ?? undefined })
    .catch((error: unknown) => { if (error instanceof AttendanceError) return error; throw error; });
  if (statement instanceof AttendanceError) return problem(400, 'Export invalide', statement.message, 'export_query_invalid');
  if (statement.rows.length > CSV_EXPORT_MAX_ROWS) {
    return problem(413, 'Export trop volumineux',
      'Plus de 10 000 journées correspondent à cette période. Aucun fichier partiel n’a été créé. Réduisez la période puis relancez l’export.', 'export_too_large');
  }
  const csv = buildCsv(
    ['Équipe', ...ATTENDANCE_STATEMENT_DAY_HEADERS],
    statement.rows.map((row) => [row.team, ...attendanceStatementDayCells(row)]),
  );
  // Comme le décompte d'équipe : périmètre, période et volume, sans nom ni durée.
  await audit({ organizationId: user.organizationId, actorId: user.id, action: 'export.attendance', subjectType: 'export',
    data: { scope: 'self', teamIds: statement.teamIds, from: statement.from, to: statement.to, count: statement.rows.length } });
  return csvResponse(`tempo-mon-pointage-${statement.from}-${statement.to}.csv`, csv);
});
