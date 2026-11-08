// Colonnes communes des décomptes de pointage en CSV : celui d'une équipe
// (responsable) et celui de la personne connectée (soi-même), pour que les
// deux fichiers disent la même chose d'une même journée (rapport H §8).

import { ATTENDANCE_MARKER_LABELS } from '@/server/domain/attendance-working-time';
import type { AttendanceStatementRow, AttendanceStatementState, AttendanceStatementValidation } from './attendance-export';

const STATE_FR: Record<AttendanceStatementState, string> = {
  COMPLETE: 'Complète', OPEN: 'Sortie manquante', INCOHERENT: 'Incohérente', NO_PUNCH: 'Sans pointage',
  CORRECTED_EMPTY: 'Aucun travail après correction', SOURCE_ERROR: 'Sources à vérifier',
};
const VALIDATION_FR: Record<AttendanceStatementValidation, string> = { APPROVED: 'Validée', PENDING_CORRECTION: 'Correction en attente', NOT_APPROVED: 'Non validée' };
// Minutes décimales (virgule française), sans séparateur de milliers ni arrondi au quart d'heure.
const minuteFormat = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2, useGrouping: false });
const minutes = (value: number | null) => value === null ? '' : minuteFormat.format(value);

export const ATTENDANCE_STATEMENT_DAY_HEADERS = ['Date', 'Minutes pointées', 'Minutes de pause', 'Minutes prévues', 'État de la journée', 'Correction appliquée', 'Validation', 'Repères'];

export function attendanceStatementDayCells(row: AttendanceStatementRow): string[] {
  return [
    row.workDate,
    minutes(row.workedMilliseconds === null ? null : row.workedMilliseconds / 60_000), minutes(row.breakMilliseconds === null ? null : row.breakMilliseconds / 60_000),
    minutes(row.expectedMinutes), STATE_FR[row.state], row.corrected ? 'Oui' : 'Non', VALIDATION_FR[row.validation],
    row.markers.map((marker) => ATTENDANCE_MARKER_LABELS[marker.code]).join(' | '),
  ];
}
