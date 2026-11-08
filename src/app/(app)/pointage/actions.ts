'use server';
import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { AttendanceError, isAttendanceKind, type AttendanceKind, type AttendancePoint } from '@/server/domain/attendance';
import { ShiftTimeError, civilTimeToInstant } from '@/lib/shift-time';
import { DomainError } from '@/server/services/errors';
import { approveAttendanceDay, getAttendanceDay, recordWebAttendance, requestAttendanceCorrection, reviewAttendanceCorrection, withdrawAttendanceCorrection } from '@/server/services/attendance';
import { takeRateLimit } from '@/lib/rate-limit';

export type AttendanceFormState = { error?: string; success?: string; code?: string;
  recorded?: { kind: AttendanceKind; occurredAt: string; workDate: string; timeZone: string; replayed: boolean } };
function refreshAttendance() {
  revalidatePath('/pointage'); revalidatePath('/accueil'); revalidatePath('/equipe-maintenant');
}
export async function attendanceAction(_previous: AttendanceFormState, form: FormData): Promise<AttendanceFormState> {
  const actor = await requireUser();
  if (!takeRateLimit(`attendance:${actor.id}`, 60, 60_000).allowed) return { code: 'rate_limited', error: 'Patientez une minute avant de recommencer.' };
  const text = (name: string) => String(form.get(name) ?? '');
  const teamId = text('teamId');
  const action = text('operation');
  try {
    if (action === 'clock') {
      const kind = text('kind');
      if (!isAttendanceKind(kind)) return { code: 'invalid_kind', error: 'Choisissez une action de pointage valide.' };
      const result = await recordWebAttendance(actor, { teamId, kind, eventId: text('eventId'), snapshotToken: text('snapshotToken') });
      const labels = { IN: 'Entrée', BREAK_START: 'Pause', BREAK_END: 'Reprise', OUT: 'Sortie' };
      const instant = new Intl.DateTimeFormat('fr-FR', { timeZone: result.timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(result.occurredAt));
      refreshAttendance();
      return { code: result.replayed ? 'attendance_replayed' : 'attendance_recorded',
        success: `${labels[result.kind]} ${result.replayed ? 'déjà enregistrée' : 'enregistrée'} le ${instant}.`,
        recorded: { kind: result.kind, occurredAt: result.occurredAt, workDate: result.workDate, timeZone: result.timeZone, replayed: result.replayed } };
    } else if (action === 'correction') {
      const day = await getAttendanceDay(actor, teamId, actor.id, text('workDate'));
      const raw = text('points');
      const encoded = form.get('pointsJson');
      if (raw.length > 6000) return { error: 'La correction est trop longue.' };
      let points: AttendancePoint[] = [];
      if (encoded !== null) {
        if (typeof encoded !== 'string' || encoded.length > 20000) return { error: 'La correction est trop longue.' };
        try { points = z.array(z.object({ kind: z.enum(['IN', 'BREAK_START', 'BREAK_END', 'OUT']), at: z.number().int().safe() })).max(64).parse(JSON.parse(encoded)); }
        catch { return { error: 'La chronologie est incomplète. Vérifiez chaque événement avant de transmettre.' }; }
      } else for (const line of raw.split(/\r?\n/).filter((value) => value.trim())) {
        const match = /^(IN|BREAK_START|BREAK_END|OUT)\s+(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(line.trim());
        if (!match || !isAttendanceKind(match[1]) || Number(match[3]) > 23 || Number(match[4]) > 59) return { error: 'Utilisez une ligne par événement, par exemple IN 2030-01-07T08:00.' };
        points.push({ kind: match[1], at: civilTimeToInstant(match[2], Number(match[3]) * 60 + Number(match[4]), day.timeZone).getTime() });
      }
      await requestAttendanceCorrection(actor, { teamId, workDate: text('workDate'), fingerprint: text('fingerprint'), points, reason: text('reason') });
    } else if (action === 'review') {
      const version = z.coerce.number().int().min(1).parse(form.get('version'));
      if (!['approve', 'reject'].includes(text('decision'))) return { error: 'Choisissez une décision.' };
      await reviewAttendanceCorrection(actor, { correctionId: text('correctionId'), expectedVersion: version, fingerprint: text('fingerprint'), approve: text('decision') === 'approve', comment: text('comment') });
    } else if (action === 'withdraw') {
      const version = z.coerce.number().int().min(1).parse(form.get('version'));
      await withdrawAttendanceCorrection(actor, { correctionId: text('correctionId'), expectedVersion: version });
    } else if (action === 'approve-day') {
      const version = z.coerce.number().int().min(0).parse(form.get('version'));
      await approveAttendanceDay(actor, { teamId, userId: text('userId'), workDate: text('workDate'), fingerprint: text('fingerprint'), expectedVersion: version, confirmLongSession: form.get('confirmLongSession') === 'on' });
    } else return { error: 'Action inconnue.' };
    refreshAttendance();
    return { success: action === 'correction' ? 'Correction transmise au responsable.' : action === 'withdraw' ? 'Proposition retirée.' : 'Enregistré.' };
  } catch (error) {
    if (error instanceof DomainError || error instanceof AttendanceError || error instanceof ShiftTimeError) {
      if (action === 'clock') refreshAttendance();
      return { code: error.code, error: error.message };
    }
    if (error instanceof z.ZodError) return { code: 'validation_error', error: 'Vérifiez les valeurs du formulaire.' };
    throw error;
  }
}
