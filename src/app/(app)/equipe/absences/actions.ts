'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { formatRangeFr, isValidISODate } from '@/lib/dates';
import { requirePermission } from '@/server/acl/engine';
import { recordingInputKey } from '@/server/domain/team-recording';
import { DomainError } from '@/server/services/errors';
import { recordTeamAbsence, previewTeamAbsence, type TeamAbsencePreview } from '@/server/services/leave-requests';

const isoDate = z.string().refine(isValidISODate, 'Date invalide.');
const formSchema = z.object({
  targetUserId: z.string().min(1, 'Choisissez une personne.'),
  leaveTypeId: z.string().min(1, 'Choisissez un type d’absence.'),
  startDate: isoDate,
  endDate: isoDate,
  dayPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']).optional(),
  startBoundary: z.enum(['FULL', 'AFTERNOON']).optional(),
  endBoundary: z.enum(['FULL', 'MORNING']).optional(),
}).refine((value) => value.endDate >= value.startDate, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.',
  path: ['endDate'],
});

export interface RecordTeamAbsenceState {
  ok?: boolean;
  preview?: TeamAbsencePreview;
  /** Empreinte de la saisie vérifiée : la confirmation doit la renvoyer telle quelle. */
  previewKey?: string;
  error?: string;
  requestId?: string;
  /** Résumé de la saisie enregistrée, pour le message de succès. */
  recorded?: { subjectName: string; leaveTypeLabel: string; range: string; chargedDays: number; debitsBalance: boolean };
  warnings?: string[];
  alerts?: Array<{
    level: 'info' | 'warn' | 'block';
    code: string;
    message: string;
  }>;
}

export async function recordTeamAbsenceAction(
  _previous: RecordTeamAbsenceState,
  formData: FormData,
): Promise<RecordTeamAbsenceState> {
  const actor = await requirePermission('request.record.team');
  const parsed = formSchema.safeParse({
    targetUserId: formData.get('targetUserId'),
    leaveTypeId: formData.get('leaveTypeId'),
    startDate: formData.get('startDate'),
    endDate: formData.get('endDate'),
    dayPart: formData.get('dayPart') || undefined,
    startBoundary: formData.get('startBoundary') || undefined,
    endBoundary: formData.get('endBoundary') || undefined,
  });
  if (!parsed.success) {
    return {
      error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations saisies.',
    };
  }

  const value = parsed.data;
  const sameDay = value.startDate === value.endDate;
  const dayPart = value.dayPart ?? 'FULL';
  const input = {
    targetUserId: value.targetUserId,
    leaveTypeId: value.leaveTypeId,
    startDate: value.startDate,
    endDate: value.endDate,
    startPart: sameDay ? dayPart : value.startBoundary ?? 'FULL',
    endPart: sameDay ? dayPart : value.endBoundary ?? 'FULL',
  };
  const key = recordingInputKey(input);
  try {
    if (formData.get('intent') === 'preview') {
      return { preview: await previewTeamAbsence(actor, input), previewKey: key };
    }
    // La confirmation porte exactement la saisie vérifiée : sinon l'aperçu
    // affiché ne correspondrait plus à ce qui serait enregistré.
    if (formData.get('previewKey') !== key) {
      return { error: 'La saisie a changé depuis la vérification. Vérifiez-la de nouveau avant de confirmer.' };
    }
    const result = await recordTeamAbsence(actor, input);

    revalidatePath('/equipe/absences');
    revalidatePath('/accueil');
    revalidatePath('/calendrier');
    revalidatePath('/equipe');
    revalidatePath('/demandes');
    revalidatePath('/mes-conges');
    revalidatePath('/pilotage');
    return {
      ok: true,
      requestId: result.request.id,
      recorded: {
        subjectName: result.subjectName,
        leaveTypeLabel: result.leaveTypeLabel,
        range: formatRangeFr(input.startDate, input.endDate),
        chargedDays: Number(result.request.chargedQuantity),
        debitsBalance: result.debitsBalance,
      },
      warnings: result.warnings,
      alerts: result.coverage.alerts,
    };
  } catch (error) {
    if (error instanceof DomainError) return { error: error.message };
    throw error;
  }
}
