'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/server/acl/engine';
import { db } from '@/server/db';
import { canManageAssignedTeamRule } from '@/server/domain/team-rule-scope';
import { audit } from '@/server/services/audit';

const continuityRuleSchema = z.object({
  teamId: z.string().min(1),
  coverageThresholdType: z.enum(['ABSOLUTE', 'PERCENT']),
  minimumAvailable: z.coerce.number().int().min(0).max(500),
  minimumAvailablePercent: z.coerce.number().int().min(0).max(100),
  coverageMode: z.enum(['OFF', 'WARN', 'BLOCK']),
});

export type ContinuityRuleInput = z.input<typeof continuityRuleSchema>;

export type ContinuityRuleResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

export async function updateAssignedContinuityRuleAction(
  input: ContinuityRuleInput,
): Promise<ContinuityRuleResult> {
  const actor = await requirePermission('coverage.rule.manage.assigned');
  const parsed = continuityRuleSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Règle de continuité invalide.',
    };
  }
  const data = parsed.data;

  const updated = await db.$transaction(async (tx) => {
    const team = await tx.team.findFirst({
      where: {
        id: data.teamId,
        organizationId: actor.organizationId,
        active: true,
      },
      select: {
        id: true,
        name: true,
        managerId: true,
        ruleEditors: { select: { userId: true } },
      },
    });
    if (
      !team
      || !canManageAssignedTeamRule({
        actorId: actor.id,
        managerId: team.managerId,
        editorUserIds: team.ruleEditors.map((editor) => editor.userId),
      })
    ) {
      return null;
    }

    await tx.team.update({
      where: { id: team.id },
      data: {
        coverageThresholdType: data.coverageThresholdType,
        minimumAvailable: data.minimumAvailable,
        minimumAvailablePercent: data.minimumAvailablePercent,
        coverageMode: data.coverageMode,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team.continuity_rule.update',
      subjectType: 'team',
      subjectId: team.id,
      data: {
        thresholdType: data.coverageThresholdType,
        minimumAvailable: data.minimumAvailable,
        minimumAvailablePercent: data.minimumAvailablePercent,
        mode: data.coverageMode,
      },
    }, tx);
    return team;
  });

  if (!updated) {
    return {
      ok: false,
      error: 'Cette équipe ne vous est pas assignée ou n’est plus active.',
    };
  }

  revalidatePath('/admin/continuite');
  revalidatePath('/admin/equipes');
  return { ok: true, message: `Règle de ${updated.name} enregistrée.` };
}
