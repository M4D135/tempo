'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionDate, actionId, actionInput, actionVersion } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { ShiftTimeError } from '@/lib/shift-time';
import { TeamPlanningError } from '@/server/domain/team-planning';
import { saveTeamPlanningConfig, saveTeamCycleAssignment, generateTeamPlanningDraft, copyPublishedTeamPlanningDraft, updateTeamPlanningDraftShift, simulateTeamPlanningDraft, publishTeamPlanningDraft, getTeamPlanningDraftReplacementSuggestions, manageTeamPlanningDraft, createTodayPlanningAdjustment } from '@/server/services/team-planning';

async function action<T>(run: () => Promise<T>) {
  try { const data = await run(); return { ok: true as const, data }; }
  catch (error) { if (error instanceof DomainError || error instanceof TeamPlanningError || error instanceof ShiftTimeError) return { ok: false as const, error: error.message, code: error.code }; throw error; }
}
// Constat S6 : formes exactes des objets reçus du navigateur.
const cycleAssignmentInput = z.object({ id: actionId.optional(), expectedVersion: actionVersion.optional(), userId: actionId, startDate: actionDate,
  endDate: actionDate.nullable(), offset: z.number().int().min(0).max(1000), positionCode: z.string().min(1).max(40), cycleCode: z.string().min(1).max(40).nullable().optional() });
const draftPeriodInput = z.object({ startDate: actionDate, endDate: actionDate, configVersion: actionVersion, name: z.string().max(120).optional() });
const draftTimingInput = z.object({ startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(0).max(1440), endDayOffset: z.union([z.literal(0), z.literal(1)]),
  breakMinutes: z.number().int().min(0).max(1440),
  plannedBreaks: z.array(z.object({ startMinute: z.number().int().min(0).max(1439), dayOffset: z.union([z.literal(0), z.literal(1)]), durationMinutes: z.number().int().min(1).max(1440) })).max(20).optional() });
const draftShiftInput = z.union([
  z.object({ shiftId: actionId, remove: z.literal(true) }),
  z.object({ shiftId: actionId.optional(), userId: actionId, date: actionDate, slotCode: z.string().min(1).max(40), positionCode: z.string().min(1).max(40), timing: draftTimingInput.optional() }),
]);
const draftManageInput = z.object({ name: z.string().max(120).optional(), status: z.enum(['DRAFT', 'ARCHIVED']).optional() });

function refresh(teamId?: string) {
  for (const path of ['/planning-equipe', '/calendrier', '/pilotage', '/accueil']) revalidatePath(path);
  if (teamId) { revalidatePath(`/admin/equipes/${teamId}/organisation`); revalidatePath(`/admin/equipes/${teamId}/configuration`); }
}
export async function savePlanningConfigAction(teamId: string, version: number, effectiveFrom: string, settings: unknown, confirm = false) {
  return action(async () => {
    const user = await requireUser();
    const input = actionInput(z.object({ teamId: actionId, version: actionVersion, effectiveFrom: actionDate, settings: z.unknown(), confirm: z.boolean().optional() }), { teamId, version, effectiveFrom, settings, confirm });
    const result = await saveTeamPlanningConfig(user, input.teamId, input.version, input.effectiveFrom, input.settings, { confirm: input.confirm === true });
    refresh(input.teamId);
    return result;
  });
}
export async function saveCycleAssignmentAction(teamId: string, input: Parameters<typeof saveTeamCycleAssignment>[2]) {
  return action(async () => {
    const user = await requireUser();
    const validated = actionInput(z.object({ teamId: actionId, input: cycleAssignmentInput }), { teamId, input });
    const result = await saveTeamCycleAssignment(user, validated.teamId, validated.input);
    refresh(validated.teamId);
    return result;
  });
}
export async function generatePlanningDraftAction(teamId: string, input: Parameters<typeof generateTeamPlanningDraft>[2]) {
  return action(async () => {
    const user = await requireUser();
    const validated = actionInput(z.object({ teamId: actionId, input: draftPeriodInput }), { teamId, input });
    const result = await generateTeamPlanningDraft(user, validated.teamId, validated.input);
    refresh(validated.teamId);
    return result;
  });
}
export async function copyPublishedPlanningDraftAction(teamId: string, input: Parameters<typeof copyPublishedTeamPlanningDraft>[2]) {
  return action(async () => {
    const user = await requireUser();
    const validated = actionInput(z.object({ teamId: actionId, input: draftPeriodInput }), { teamId, input });
    const result = await copyPublishedTeamPlanningDraft(user, validated.teamId, validated.input);
    refresh(validated.teamId);
    return result;
  });
}
export async function suggestPlanningDraftReplacementsAction(draftId: string, version: number, shiftId: string) {
  return action(async () => {
    const user = await requireUser();
    const input = actionInput(z.object({ draftId: actionId, version: actionVersion, shiftId: actionId }), { draftId, version, shiftId });
    return getTeamPlanningDraftReplacementSuggestions(user, input.draftId, input.version, input.shiftId);
  });
}
export async function editPlanningDraftShiftAction(draftId: string, version: number, input: Parameters<typeof updateTeamPlanningDraftShift>[3]) {
  return action(async () => {
    const user = await requireUser();
    const validated = actionInput(z.object({ draftId: actionId, version: actionVersion, input: draftShiftInput }), { draftId, version, input });
    const result = await updateTeamPlanningDraftShift(user, validated.draftId, validated.version, validated.input);
    refresh();
    return result;
  });
}
export async function simulatePlanningDraftAction(draftId: string, version: number) {
  return action(async () => {
    const user = await requireUser();
    const input = actionInput(z.object({ draftId: actionId, version: actionVersion }), { draftId, version });
    return simulateTeamPlanningDraft(user, input.draftId, input.version);
  });
}
export async function publishPlanningDraftAction(draftId: string, version: number, hash: string, exceptionReason?: string) {
  return action(async () => {
    const user = await requireUser();
    const input = actionInput(z.object({ draftId: actionId, version: actionVersion, hash: z.string().min(1), exceptionReason: z.string().max(2000).optional() }), { draftId, version, hash, exceptionReason });
    const result = await publishTeamPlanningDraft(user, input.draftId, input.version, input.hash, input.exceptionReason);
    refresh();
    return result;
  });
}

export async function managePlanningDraftAction(draftId: string, version: number, input: Parameters<typeof manageTeamPlanningDraft>[3]) {
  return action(async () => {
    const user = await requireUser();
    const validated = actionInput(z.object({ draftId: actionId, version: actionVersion, input: draftManageInput }), { draftId, version, input });
    const result = await manageTeamPlanningDraft(user, validated.draftId, validated.version, validated.input);
    refresh();
    return result;
  });
}
export async function adjustTodayPlanningAction(teamId: string, configVersion: number) {
  return action(async () => {
    const user = await requireUser();
    const input = actionInput(z.object({ teamId: actionId, configVersion: actionVersion }), { teamId, configVersion });
    const result = await createTodayPlanningAdjustment(user, input.teamId, input.configVersion);
    refresh(input.teamId);
    return result;
  });
}
