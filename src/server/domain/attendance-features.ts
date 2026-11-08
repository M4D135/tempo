import { allowedAttendanceKinds, type AttendanceKind, type AttendanceState } from './attendance';

/** Une désactivation ferme les nouvelles intentions sans immobiliser une
 * session déjà ouverte : finir une pause ou sortir restent possibles. */
export function attendanceKindsForFeatures(state: AttendanceState, newActionsEnabled: boolean): AttendanceKind[] {
  return allowedAttendanceKinds(state).filter((kind) => newActionsEnabled || kind === 'OUT' || kind === 'BREAK_END');
}

/** Une ancienne règle active ne suffit pas à fabriquer une nouvelle journée
 * par correction après désactivation. Les traces existantes restent corrigeables. */
export function canRequestAttendanceCorrectionForFeatures(input: {
  attendanceEnabled: boolean; correctionsEnabled: boolean; rawCount: number; correctionCount: number; historicalPublishedService?: boolean;
}): boolean {
  return input.correctionsEnabled && (input.attendanceEnabled || input.rawCount > 0 || input.correctionCount > 0 || !!input.historicalPublishedService);
}

/** Lot 18 : une équipe propose la badgeuse web quand ses modules Pointage et
 * Badgeuse web sont actifs et que sa règle datée autorise le pointage
 * personnel sur le web (mêmes conditions que la badgeuse elle-même). Repère
 * d'affichage seulement : chaque écriture garde ses propres contrôles. */
export function teamOffersWebClock(input: {
  features: { attendance?: boolean; attendance_web?: boolean } | null | undefined;
  policy: { attendanceEnabled: boolean; webClockEnabled: boolean } | null | undefined;
}): boolean {
  return input.features?.attendance === true && input.features.attendance_web === true
    && input.policy?.attendanceEnabled === true && input.policy.webClockEnabled === true;
}
