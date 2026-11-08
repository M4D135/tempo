import { z } from 'zod';
import { addDays, diffDays, isValidISODate } from '@/lib/dates';
import type { TeamMembershipPeriod } from './team-membership';
import { planningCycle, planningSettingsAt, TeamPlanningError, type TeamPlanningRevision } from './team-planning';

export class TeamRotationError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'TeamRotationError'; }
}
export interface SaveTeamRotationGroupInput { id?: string; expectedVersion?: number; name: string; userIds: string[]; active?: boolean }
export interface ApplyTeamRotationGroupInput { groupId: string; expectedVersion: number; configVersion: number; startDate: string; endDate: string | null; firstCycleDay: number; positionCode: string; cycleCode?: string | null }
const id = z.string().trim().min(1).max(100);
const date = z.string().refine(isValidISODate);
const groupSchema = z.object({ id: id.optional(), expectedVersion: z.number().int().min(1).optional(),
  name: z.string().trim().min(1).max(60), userIds: z.array(id).max(500), active: z.boolean().default(true) }).strict();
const applicationSchema = z.object({ groupId: id, expectedVersion: z.number().int().min(1), configVersion: z.number().int().min(1),
  startDate: date, endDate: date.nullable(), firstCycleDay: z.number().int().min(1).max(84), positionCode: z.string().trim().min(1).max(30), cycleCode: z.string().trim().min(1).max(30).regex(/^[a-zA-Z0-9_-]+$/).nullable().optional() }).strict();

export function normalizeRotationGroup(input: SaveTeamRotationGroupInput) {
  const result = groupSchema.safeParse(input);
  if (!result.success || (result.data.id && !result.data.expectedVersion)) throw new TeamRotationError('invalid_rotation_group', 'Choisissez un nom de 1 à 60 caractères et au maximum 500 personnes. Rechargez un groupe avant de le modifier.');
  const normalizedName = result.data.name.toLocaleLowerCase('fr-FR').normalize('NFC');
  if (normalizedName.length > 60) throw new TeamRotationError('invalid_rotation_group', 'Choisissez un nom de groupe plus court.');
  return { ...result.data, normalizedName, userIds: [...new Set(result.data.userIds)].sort() };
}

export function normalizeRotationApplication(input: ApplyTeamRotationGroupInput) {
  const result = applicationSchema.safeParse(input);
  if (!result.success || (result.data.endDate && result.data.endDate < result.data.startDate)) throw new TeamRotationError('invalid_rotation_application', 'Vérifiez les dates, le poste et le premier jour de cycle. Rechargez les versions du groupe et des horaires.');
  return result.data;
}

/** Le jour choisi est celui observé à la date de début, pas le décalage brut
 * relatif à l’ancre globale de l’équipe. */
export function rotationOffsetForFirstDay(anchorDate: string, startDate: string, firstCycleDay: number, cycleLength: number) {
  if (!isValidISODate(anchorDate) || !isValidISODate(startDate) || !Number.isInteger(cycleLength) || cycleLength < 1 || cycleLength > 84
    || !Number.isInteger(firstCycleDay) || firstCycleDay < 1 || firstCycleDay > cycleLength) throw new TeamRotationError('invalid_cycle_day', 'Choisissez un jour existant dans le cycle applicable à la date de début.');
  const value = firstCycleDay - 1 - diffDays(anchorDate, startDate);
  return ((value % cycleLength) + cycleLength) % cycleLength;
}

export function rotationApplicationOffset(input: ApplyTeamRotationGroupInput, revisions: readonly TeamPlanningRevision[], today: string) {
  if (input.startDate <= today) throw new TeamRotationError('past_rotation_application', 'Une nouvelle affectation de groupe commence au plus tôt demain. Les journées commencées sont conservées.');
  const settings = planningSettingsAt(revisions, input.startDate);
  const changeDates = [...new Set(revisions.filter((revision) => revision.effectiveFrom > input.startDate && (!input.endDate || revision.effectiveFrom <= input.endDate)).map((revision) => revision.effectiveFrom))];
  const effective = [settings, ...changeDates.map((date) => planningSettingsAt(revisions, date))];
  if (effective.some((config) => config.mode !== 'CYCLE')) throw new TeamRotationError('rotation_requires_cycle', 'Choisissez une période entièrement configurée en cycles pour appliquer ce groupe.');
  if (effective.some((config) => !config.positions.some((position) => position.code === input.positionCode))) throw new TeamRotationError('unknown_position', 'Le poste doit exister dans les révisions applicables à toute la période.');
  try {
    const cycles = effective.map((config) => planningCycle(config, input.cycleCode));
    const offset = rotationOffsetForFirstDay(cycles[0].anchorDate, input.startDate, input.firstCycleDay, cycles[0].days.length);
    if (cycles.some((cycle) => offset >= cycle.days.length)) throw new TeamRotationError('invalid_cycle_offset', 'Le décalage choisi ne correspond pas au cycle dans une révision future. Séparez les périodes d’affectation.');
    return offset;
  } catch (error) {
    if (error instanceof TeamPlanningError) throw new TeamRotationError(error.code, error.message);
    throw error;
  }
}

/** La totalité de la période doit être couverte ; un simple chevauchement ne
 * suffit pas. Des rattachements contigus peuvent former une seule couverture. */
export function rotationMembershipCovers(input: { primaryTeamId: string | null; memberships: readonly (TeamMembershipPeriod & { teamId: string })[] }, teamId: string, startDate: string, endDate: string | null) {
  if (input.primaryTeamId === teamId) return true;
  let cursor = startDate;
  for (const period of input.memberships.filter((m) => m.teamId === teamId).sort((a, b) => (a.startDate ?? '').localeCompare(b.startDate ?? ''))) {
    if (period.endDate && period.endDate < cursor) continue;
    if (period.startDate && period.startDate > cursor) return false;
    if (!period.endDate || (endDate && period.endDate >= endDate)) return true;
    if (period.endDate === '9999-12-31') return false;
    cursor = addDays(period.endDate, 1);
  }
  return false;
}
