'use server';
import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { saveAttendancePolicy } from '@/server/services/attendance';
import { AttendanceError } from '@/server/domain/attendance';
import { DomainError } from '@/server/services/errors';
import { takeRateLimit } from '@/lib/rate-limit';
import { parseTimeOfDay } from '@/lib/time-of-day';
import type { AttendanceFormState } from '../../pointage/actions';

export async function attendanceSettingsAction(_state: AttendanceFormState, form: FormData): Promise<AttendanceFormState> {
  const actor = await requireUser();
  if (!takeRateLimit(`attendance-settings:${actor.id}`, 30, 60_000).allowed) return { error: 'Patientez une minute avant de recommencer.' };
  const text = (key: string) => String(form.get(key) ?? '');
  const version = () => z.coerce.number().int().min(0).parse(form.get('version'));
  try {
    if (text('operation') !== 'policy') return { error: 'Action inconnue.' };
    const workDayStartMinutes = parseTimeOfDay(text('workDayStart'));
    if (workDayStartMinutes === null) return { error: 'Choisissez une heure de changement de journée valide, par exemple 04:00.' };
    await saveAttendancePolicy(actor, text('teamId'), version(), { effectiveFrom: text('effectiveFrom'), timeZone: text('timeZone'), attendanceEnabled: form.get('attendanceEnabled') === 'on', webClockEnabled: form.get('webClockEnabled') === 'on', workDayStartMinutes, attendanceToleranceMinutes: Number(text('attendanceToleranceMinutes')), reminderEnabled: form.get('reminderEnabled') === 'on', reminderDelayMinutes: Number(text('reminderDelayMinutes') || 30), reminderQuietStartMinutes: text('reminderQuietStart') ? parseTimeOfDay(text('reminderQuietStart')) ?? -1 : null, reminderQuietEndMinutes: text('reminderQuietEnd') ? parseTimeOfDay(text('reminderQuietEnd')) ?? -1 : null, reminderManagerEscalationMinutes: text('reminderManagerEscalationMinutes') ? Number(text('reminderManagerEscalationMinutes')) : null });
    revalidatePath(`/admin/equipes/${text('teamId')}/configuration`);
    revalidatePath('/admin/badgeuses'); revalidatePath('/pointage'); revalidatePath('/equipe-maintenant'); revalidatePath('/accueil');
    return { success: 'Enregistré.' };
  } catch (error) {
    if (error instanceof DomainError || error instanceof AttendanceError) return { error: error.message };
    if (error instanceof z.ZodError) return { error: 'Vérifiez les valeurs du formulaire.' };
    throw error;
  }
}
