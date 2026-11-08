'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionDate, actionId, actionInput, actionVersion } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { TeamPlanningError } from '@/server/domain/team-planning';
import { ShiftTimeError } from '@/lib/shift-time';
import { applyTeamRotationGroup, saveTeamRotationGroup, TeamRotationError, type ApplyTeamRotationGroupInput, type SaveTeamRotationGroupInput } from '@/server/services/team-rotation-groups';

// Constat S6 : formes validées en tête, dans la conversion des erreurs.
const applyGroupInput = z.object({ groupId: actionId, expectedVersion: actionVersion, configVersion: actionVersion, startDate: actionDate, endDate: actionDate.nullable(),
  firstCycleDay: z.number().int().min(1).max(1000), positionCode: z.string().min(1).max(40), cycleCode: z.string().min(1).max(40).nullable().optional() });
const saveGroupInput = z.object({ id: actionId.optional(), expectedVersion: actionVersion.optional(), name: z.string().max(120), userIds: z.array(actionId).max(500), active: z.boolean().optional() });

async function run<T>(teamId: string, operation: () => Promise<T>) {
  try {
    const data = await operation();
    revalidatePath(`/admin/equipes/${teamId}/rotations`);
    revalidatePath(`/admin/equipes/${teamId}/organisation`);
    revalidatePath(`/admin/equipes/${teamId}/configuration`);
    revalidatePath('/planning-equipe');
    return { ok: true as const, data };
  } catch (error) {
    if (error instanceof DomainError || error instanceof TeamPlanningError || error instanceof ShiftTimeError || error instanceof TeamRotationError) return { ok: false as const, error: error.message };
    throw error;
  }
}

export async function saveRotationGroupAction(teamId: string, input: SaveTeamRotationGroupInput) {
  return run(teamId, async () => {
    const valid = actionInput(z.object({ teamId: actionId, input: saveGroupInput }), { teamId, input });
    return saveTeamRotationGroup(await requireUser(), valid.teamId, valid.input);
  });
}

export async function applyRotationGroupAction(teamId: string, input: ApplyTeamRotationGroupInput) {
  return run(teamId, async () => {
    const valid = actionInput(z.object({ teamId: actionId, input: applyGroupInput }), { teamId, input });
    return applyTeamRotationGroup(await requireUser(), valid.teamId, valid.input);
  });
}
