import { requireUser } from '@/server/auth';
import { handleApi, problem } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { AttendanceError } from '@/server/domain/attendance';
import { CSV_EXPORT_MAX_ROWS } from '@/server/domain/request-interchange';
import { getAttendanceStatement } from '@/server/services/attendance-export';
import { ATTENDANCE_STATEMENT_DAY_HEADERS, attendanceStatementDayCells } from '@/server/services/attendance-statement-csv';
import { audit } from '@/server/services/audit';

/** Constat R2 : décompte de pointage d'une équipe examinée, par personne et par jour. */
export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const params = new URL(req.url).searchParams;
  const statement = await getAttendanceStatement(user, { teamId: params.get('teamId') ?? undefined, from: params.get('from') ?? undefined, to: params.get('to') ?? undefined })
    .catch((error: unknown) => { if (error instanceof AttendanceError) return error; throw error; });
  if (statement instanceof AttendanceError) return problem(400, 'Export invalide', statement.message, 'export_query_invalid');
  if (statement.rows.length > CSV_EXPORT_MAX_ROWS) {
    return problem(413, 'Export trop volumineux',
      'Plus de 10 000 journées correspondent à cette période. Aucun fichier partiel n’a été créé. Réduisez la période puis relancez l’export.', 'export_too_large');
  }
  const csv = buildCsv(
    ['Email', 'Personne', ...ATTENDANCE_STATEMENT_DAY_HEADERS],
    statement.rows.map((row) => [row.email, row.name, ...attendanceStatementDayCells(row)]),
  );
  // Ni nom, ni adresse, ni durée : l'équipe, la période et le volume suffisent à tracer l'export.
  await audit({ organizationId: user.organizationId, actorId: user.id, action: 'export.attendance', subjectType: 'export',
    data: { teamId: statement.teamId, from: statement.from, to: statement.to, count: statement.rows.length } });
  return csvResponse(`tempo-pointage-${statement.from}-${statement.to}.csv`, csv);
});
