'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { setTeamAssignment } from '@/server/services/team-memberships';

export type TeamAssignmentResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

const schema = z.object({
  userId: z.string().min(1),
  teamId: z.string().min(1),
  kind: z.enum(['NONE', 'PRIMARY', 'SECONDARY']),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

export async function setTeamAssignmentAction(
  rawInput: z.input<typeof schema>,
): Promise<TeamAssignmentResult> {
  const admin = await requirePermission('team.manage');
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, error: 'Le rattachement transmis est invalide.' };
  }

  try {
    await setTeamAssignment({
      organizationId: admin.organizationId,
      actorId: admin.id,
      ...parsed.data,
    });
    revalidatePath('/admin/equipes');
    revalidatePath(`/admin/equipes/${parsed.data.teamId}`);
    revalidatePath('/admin/utilisateurs');
    revalidatePath('/accueil');
    revalidatePath('/calendrier');
    return {
      ok: true,
      message: parsed.data.kind === 'NONE'
        ? 'La personne a été retirée de cette équipe.'
        : parsed.data.kind === 'PRIMARY'
          ? 'Cette équipe est maintenant son équipe principale.'
          : 'Le rattachement secondaire a été enregistré.',
    };
  } catch (error) {
    if (error instanceof DomainError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}
