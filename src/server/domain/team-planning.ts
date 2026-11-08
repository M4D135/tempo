import { workingTimeSettingsShape } from './working-time-schema';
import { planningCycle, planningSettingsAt, TeamPlanningError, parsePlannedBreaks, validatePlannedBreaks, plannedBreakIntervals, teamShiftWorkingIntervals, teamShiftInterval, teamShiftMinutes, type ShiftBreakTiming } from '@/lib/team-planning-shared';
export { planningCycle, planningSettingsAt, TeamPlanningError, parsePlannedBreaks, validatePlannedBreaks, teamShiftWorkingIntervals, teamShiftInterval, teamShiftMinutes } from '@/lib/team-planning-shared';
import { z } from 'zod';
import { addDays, eachDay, diffDays, isValidISODate, isoWeekday } from '@/lib/dates';
import { civilTimeToInstant, resolveCivilTime, ShiftTimeError, type CivilTimeAdjustment } from '@/lib/shift-time';
import { isScheduledHalf, requestCoversHalf, type PresenceRequest } from './presence';
import type { ScheduleDay } from './duration';
import { teamMembershipOverlaps, type TeamMembershipPeriod } from './team-membership';
import { skillValidForPeriod } from './skills-validity';
import { changeNoticeIssues, workingTimeIssues, workingTimeRules, type WorkingTimeShift } from './working-time';

const civilDate = z.string().refine(isValidISODate, 'Date civile invalide.');
const code = z.string().trim().min(1).max(30).regex(/^[a-zA-Z0-9_-]+$/);
export const plannedBreakSchema = z.object({ startMinute: z.number().int().min(0).max(1439), dayOffset: z.union([z.literal(0), z.literal(1)]), durationMinutes: z.number().int().min(1).max(240) }).strict();
const plannedBreaksSchema = z.array(plannedBreakSchema).max(12);
const cycleSchema = z.object({ anchorDate: civilDate, days: z.array(code.nullable()).min(1).max(84) }).strict();
const coverageOverrideSchema = z.object({
  id: z.string().trim().min(1).max(100), startDate: civilDate, endDate: civilDate, weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  slotCode: code, positionCode: code, required: z.number().int().min(0).max(200),
  startMinute: z.number().int().min(0).max(1439).optional(), endMinute: z.number().int().min(0).max(1439).optional(),
  endDayOffset: z.union([z.literal(0), z.literal(1)]).optional(),
}).strict();
const slotSchema = z.object({ code, label: z.string().trim().min(1).max(60), startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1439), endDayOffset: z.union([z.literal(0), z.literal(1)]), breakMinutes: z.number().int().min(0).max(240), plannedBreaks: plannedBreaksSchema.optional() });
const settingsSchema = z.object({
  mode: z.enum(['OFFICE', 'CYCLE']), timezone: z.string().max(80).refine((value) => { try { new Intl.DateTimeFormat('fr', { timeZone: value }); return true; } catch { return false; } }),
  slots: z.array(slotSchema).min(1).max(8),
  positions: z.array(z.object({ code, label: z.string().trim().min(1).max(60), skillIds: z.array(z.string().min(1).max(100)).max(20), minimumBySlot: z.record(code, z.number().int().min(0).max(200)) })).min(1).max(20),
  cycle: cycleSchema, namedCycles: z.array(cycleSchema.extend({ code, label: z.string().trim().min(1).max(60) })).max(20).optional(),
  coverageOverrides: z.array(coverageOverrideSchema).max(200).optional(),
  respectHolidays: z.boolean(), coverageWeekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7), coverageMode: z.enum(['WARN', 'BLOCK']),
  minRestMinutes: z.number().int().min(0).max(2880), maxWeekMinutes: z.number().int().min(60).max(10080),
  restSeverity: z.enum(['WARN', 'BLOCK']).optional(), weeklyHoursSeverity: z.enum(['WARN', 'BLOCK']).optional(),
  // Constat R2 : repères optionnels ; un ancien paramétrage sans ces clés
  // reçoit les valeurs du Code du travail en avertissement.
  ...workingTimeSettingsShape,
}).strict();
export type TeamPlanningSettings = z.infer<typeof settingsSchema>;
export type PlanningSlot = TeamPlanningSettings['slots'][number];
export type PlanningBreak = z.infer<typeof plannedBreakSchema>;
export type PlanningCoverageOverride = z.infer<typeof coverageOverrideSchema>;

export interface TeamPlanningRevision { version: number; effectiveFrom: string; settings: TeamPlanningSettings }

/** Constat G6 : cycles (null = cycle principal) dont l'ancre ou la séquence
 * change entre deux paramétrages en cycle ; leurs affectations se décalent. */
export function shiftedCycleCodes(previous: TeamPlanningSettings, next: TeamPlanningSettings): Array<string | null> {
  if (previous.mode !== 'CYCLE' || next.mode !== 'CYCLE') return [];
  const same = (a: TeamPlanningSettings['cycle'] | undefined, b: TeamPlanningSettings['cycle'] | undefined) =>
    !!a && !!b && a.anchorDate === b.anchorDate && JSON.stringify(a.days) === JSON.stringify(b.days);
  return [
    ...(same(previous.cycle, next.cycle) ? [] : [null]),
    ...(previous.namedCycles ?? []).filter((cycle) => !same(cycle, next.namedCycles?.find((item) => item.code === cycle.code))).map((cycle) => cycle.code),
  ];
}

/** Révisions datées (rapport D §13) : le paramétrage effectif diffère-t-il
 * sur au moins un jour de la période ? Une révision hors période n'invalide
 * pas un brouillon. */
export function planningSettingsDifferOn(previous: readonly TeamPlanningRevision[], next: readonly TeamPlanningRevision[], start: string, end: string): boolean {
  // Ordre des clés indifférent : un instantané relu de jsonb les réordonne.
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
  const at = (revisions: readonly TeamPlanningRevision[], date: string) => {
    try { return JSON.stringify(canonical(planningSettingsAt(revisions, date))); }
    catch (error) { if (error instanceof TeamPlanningError) return null; throw error; }
  };
  return eachDay(start, end).some((date) => at(previous, date) !== at(next, date));
}

const dstHhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

function localCivilMinute(instant: Date | string, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(typeof instant === 'string' ? new Date(instant) : instant)
    .filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  return parts.hour * 60 + parts.minute;
}

function placedCivilMinute(resolution: { instant: Date; adjustment: CivilTimeAdjustment | null }, civilMinute: number, timeZone: string): number {
  return resolution.adjustment === 'first_occurrence' ? civilMinute : localCivilMinute(resolution.instant, timeZone);
}

export interface PlanningDstAdjustment { kind: 'start' | 'end' | 'break'; civilMinute: number; adjustment: CivilTimeAdjustment; placedMinute: number }

/** Refait la résolution des bornes et des pauses à partir des horaires civils
 * du service : un ajustement de changement d'heure n'est jamais silencieux. */
export function planningShiftDstAdjustments(shift: PlanningShift): PlanningDstAdjustment[] {
  const adjustments: PlanningDstAdjustment[] = [];
  const check = (kind: PlanningDstAdjustment['kind'], date: string, civilMinute: number) => {
    const resolved = resolveCivilTime(date, civilMinute, shift.timeZone);
    if (resolved.adjustment) adjustments.push({ kind, civilMinute, adjustment: resolved.adjustment, placedMinute: placedCivilMinute(resolved, civilMinute, shift.timeZone) });
  };
  try {
    check('start', shift.date, shift.startMinute);
    check('end', addDays(shift.date, shift.endDayOffset), shift.endMinute);
    for (const pause of parsePlannedBreaks(shift.plannedBreaks)) check('break', addDays(shift.date, pause.dayOffset), pause.startMinute);
  } catch (error) {
    if (!(error instanceof ShiftTimeError || error instanceof TeamPlanningError)) throw error;
  }
  return adjustments;
}

export function planningDstAdjustmentMessage(adjustment: PlanningDstAdjustment): string {
  const subject = adjustment.kind === 'start' ? 'le début' : adjustment.kind === 'end' ? 'la fin' : 'la pause';
  const verb = adjustment.kind === 'start' ? 'placé' : 'placée';
  if (adjustment.adjustment === 'first_occurrence') return `Changement d’heure : ${subject} de ${dstHhmm(adjustment.civilMinute)} est ${verb} sur la première occurrence de cette heure.`;
  return `Changement d’heure : ${subject} de ${dstHhmm(adjustment.civilMinute)} est ${verb} à ${dstHhmm(adjustment.placedMinute)}.`;
}

function coverageDstMessage(positionLabel: string, slotLabel: string, bound: 'start' | 'end', adjustment: CivilTimeAdjustment, civilMinute: number, placedMinute: number): string {
  const verb = bound === 'start' ? 'commence' : 'finit';
  const placement = adjustment === 'first_occurrence' ? 'placée sur la première occurrence' : `placée à ${dstHhmm(placedMinute)}`;
  return `Changement d’heure : la plage requise de ${positionLabel} · ${slotLabel} ${verb} à ${dstHhmm(civilMinute)}, ${placement}.`;
}

function coverageWindow(slot: PlanningSlot, override?: PlanningCoverageOverride) {
  const startMinute = override?.startMinute ?? slot.startMinute;
  const endMinute = override?.endMinute ?? slot.endMinute;
  const endDayOffset = override?.endDayOffset ?? slot.endDayOffset;
  const startDayOffset = slot.endDayOffset === 1 && startMinute < slot.startMinute ? 1 : 0;
  return { startMinute, endMinute, endDayOffset, startDayOffset, start: startMinute + startDayOffset * 1440, end: endMinute + endDayOffset * 1440 };
}
function coverageOverrideApplies(override: PlanningCoverageOverride, date: string) {
  return override.startDate <= date && override.endDate >= date && (!override.weekdays || override.weekdays.includes(isoWeekday(date)));
}
function validateCoverageOverrides(settings: TeamPlanningSettings): void {
  const overrides = settings.coverageOverrides ?? [];
  if (new Set(overrides.map((override) => override.id)).size !== overrides.length) throw new TeamPlanningError('duplicate_coverage_override', 'Chaque besoin daté doit avoir un identifiant unique.');
  for (const override of overrides) {
    const slot = settings.slots.find((slot) => slot.code === override.slotCode);
    if (!slot || !settings.positions.some((position) => position.code === override.positionCode)) throw new TeamPlanningError('unknown_coverage_reference', 'Chaque besoin daté doit désigner un créneau et un poste existants.');
    if (override.endDate < override.startDate) throw new TeamPlanningError('invalid_coverage_dates', 'La fin du besoin doit suivre sa date de début.');
    if (override.weekdays && new Set(override.weekdays).size !== override.weekdays.length) throw new TeamPlanningError('invalid_coverage_weekdays', 'Choisissez chaque jour de semaine une seule fois pour ce besoin.');
    const timingFields = [override.startMinute, override.endMinute, override.endDayOffset].filter((field) => field !== undefined).length;
    if (timingFields !== 0 && timingFields !== 3) throw new TeamPlanningError('invalid_coverage_window', 'Précisez ensemble le début, la fin et le jour de fin de la plage requise.');
    const window = coverageWindow(slot, override);
    if (window.start < slot.startMinute || window.end > slot.endMinute + slot.endDayOffset * 1440 || window.end <= window.start) throw new TeamPlanningError('invalid_coverage_window', 'La plage requise doit rester dans le créneau choisi et sa fin doit suivre son début.');
    const possibleDays = Math.min(6, diffDays(override.startDate, override.endDate));
    if (!Array.from({ length: possibleDays + 1 }, (_, offset) => addDays(override.startDate, offset)).some((date) => coverageOverrideApplies(override, date))) throw new TeamPlanningError('invalid_coverage_weekdays', 'Aucun des jours choisis n’appartient à la période du besoin.');
  }
  for (let index = 0; index < overrides.length; index++) for (const other of overrides.slice(index + 1)) {
    const current = overrides[index];
    if (current.slotCode !== other.slotCode || current.positionCode !== other.positionCode) continue;
    const startDate = current.startDate > other.startDate ? current.startDate : other.startDate;
    const endDate = current.endDate < other.endDate ? current.endDate : other.endDate;
    if (startDate > endDate) continue;
    const slot = settings.slots.find((slot) => slot.code === current.slotCode)!;
    const first = coverageWindow(slot, current); const second = coverageWindow(slot, other);
    if (first.start >= second.end || second.start >= first.end) continue;
    const days = Math.min(6, diffDays(startDate, endDate));
    if (Array.from({ length: days + 1 }, (_, offset) => addDays(startDate, offset)).some((date) => coverageOverrideApplies(current, date) && coverageOverrideApplies(other, date))) throw new TeamPlanningError('overlapping_coverage_overrides', 'Deux besoins du même poste et créneau se chevauchent. Séparez leurs dates, leurs jours ou leurs plages horaires.');
  }
}

export function parseTeamPlanningSettings(value: unknown): TeamPlanningSettings {
  const result = settingsSchema.safeParse(value);
  if (!result.success) throw new TeamPlanningError('invalid_settings', result.error.issues[0]?.message ?? 'Paramètres de planning invalides.');
  const settings = result.data;
  if (new Set(settings.slots.map((slot) => slot.code)).size !== settings.slots.length || new Set(settings.positions.map((position) => position.code)).size !== settings.positions.length) throw new TeamPlanningError('duplicate_code', 'Chaque créneau et chaque poste doivent avoir un code unique.');
  const slots = new Set(settings.slots.map((slot) => slot.code));
  if (new Set(settings.namedCycles?.map((cycle) => cycle.code)).size !== (settings.namedCycles?.length ?? 0)) throw new TeamPlanningError('duplicate_cycle', 'Chaque cycle nommé doit avoir un code unique.');
  if ([settings.cycle, ...(settings.namedCycles ?? [])].some((cycle) => cycle.days.some((slot) => slot !== null && !slots.has(slot))) || settings.positions.some((position) => Object.keys(position.minimumBySlot).some((slot) => !slots.has(slot)))) throw new TeamPlanningError('unknown_slot', 'Un créneau du cycle ou d’un seuil n’existe plus.');
  for (const slot of settings.slots) {
    const length = slot.endMinute + slot.endDayOffset * 1440 - slot.startMinute;
    if (length <= 0 || length > 1440 || slot.breakMinutes >= length) throw new TeamPlanningError('invalid_slot', 'Les horaires doivent décrire un créneau de moins de 24 h, avec une pause plus courte que sa durée.');
    validatePlannedBreaks(slot);
    if (settings.mode === 'OFFICE' && (slot.endDayOffset !== 0 || (slot.startMinute < 720 && slot.endMinute > 720))) throw new TeamPlanningError('office_half', 'En bureau, séparez les créneaux du matin et de l’après-midi à midi.');
  }
  validateCoverageOverrides(settings);
  return settings;
}

export function defaultTeamPlanningSettings(today: string, timezone = 'Europe/Paris'): TeamPlanningSettings {
  return { mode: 'OFFICE', timezone,
    slots: [{ code: 'AM', label: 'Matin', startMinute: 540, endMinute: 720, endDayOffset: 0, breakMinutes: 0 }, { code: 'PM', label: 'Après-midi', startMinute: 780, endMinute: 1020, endDayOffset: 0, breakMinutes: 0 }],
    positions: [{ code: 'GENERAL', label: 'Équipe', skillIds: [], minimumBySlot: { AM: 1, PM: 1 } }],
    cycle: { anchorDate: today, days: ['AM', 'AM', 'AM', 'AM', 'AM', null, null] },
    respectHolidays: true, coverageWeekdays: [1, 2, 3, 4, 5], coverageMode: 'WARN', minRestMinutes: 660, maxWeekMinutes: 2880 };
}

export interface PlanningMember {
  id: string; primaryTeamId: string | null; memberships: readonly (TeamMembershipPeriod & { teamId: string })[];
  schedule: readonly ScheduleDay[] | null | undefined; holidays: ReadonlySet<string>; requests: readonly PresenceRequest[]; skillIds: readonly string[]; skillValidity?: Readonly<Record<string, unknown>>;
}
export interface PlanningCycleAssignment { userId: string; startDate: string; endDate: string | null; offset: number; positionCode: string; cycleCode?: string | null }
export interface PlanningShift {
  id: string; teamId: string; userId: string; date: string; slotCode: string; positionCode: string;
  startMinute: number; endMinute: number; endDayOffset: number; breakMinutes: number; plannedBreaks?: readonly PlanningBreak[]; requiredSkillIds: readonly string[];
  timeZone: string; startsAt: string | Date; endsAt: string | Date;
}

/**
 * Constat G4 : prédicat unique du planning et des échanges. Règle du
 * planning : un service garde la date de son début ; férié et rythme bureau
 * s'apprécient sur cette date et sur sa demi-journée de début. Une nuit de
 * veille de férié reste donc publiable et remplaçable.
 */
export function plannedServiceAvailability(member: Pick<PlanningMember, 'holidays' | 'schedule'>, shift: { date: string; startMinute: number },
  rules: { respectHolidays?: boolean; mode?: 'OFFICE' | 'CYCLE' }): 'holiday' | 'not_scheduled' | null {
  if (rules.respectHolidays && member.holidays.has(shift.date)) return 'holiday';
  if (rules.mode === 'OFFICE' && !isScheduledHalf(member.schedule, shift.date, shift.startMinute < 720 ? 'MORNING' : 'AFTERNOON')) return 'not_scheduled';
  return null;
}
export function belongsToPlanningTeam(member: PlanningMember, teamId: string, date: string): boolean {
  return member.primaryTeamId === teamId || member.memberships.some((membership) => membership.teamId === teamId && teamMembershipOverlaps(membership, { start: date, end: date }));
}
export function validatePlanningRange(start: string, end: string, today?: string) {
  if (!isValidISODate(start) || !isValidISODate(end) || end < start || diffDays(start, end) > 61) throw new TeamPlanningError('invalid_range', 'Choisissez une période de 1 à 62 jours.');
  if (today && start <= today) throw new TeamPlanningError('past_planning', 'Un nouveau planning commence au plus tôt demain ; le passé et la journée en cours sont conservés.');
}

export function generateTeamPlanning(input: { teamId: string; start: string; end: string; settings: TeamPlanningSettings; revisions?: readonly TeamPlanningRevision[]; members: readonly PlanningMember[]; assignments: readonly PlanningCycleAssignment[] }): PlanningShift[] {
  validatePlanningRange(input.start, input.end);
  const shifts: PlanningShift[] = [];
  for (const member of new Map(input.members.map((member) => [member.id, member])).values()) {
    for (const date of eachDay(input.start, input.end)) {
      const settings = input.revisions ? planningSettingsAt(input.revisions, date) : input.settings;
      if (!belongsToPlanningTeam(member, input.teamId, date) || (settings.respectHolidays && member.holidays.has(date))) continue;
      const assignments = input.assignments.filter((assignment) => assignment.userId === member.id && assignment.startDate <= date && (!assignment.endDate || assignment.endDate >= date));
      if (assignments.length > 1) throw new TeamPlanningError('overlapping_assignments', 'Deux affectations de cycle se chevauchent pour une personne.');
      const assignment = assignments[0];
      const positionCode = assignment?.positionCode ?? settings.positions[0].code;
      const position = settings.positions.find((position) => position.code === positionCode);
      if (!position) throw new TeamPlanningError('unknown_position', 'Un poste affecté n’existe plus. Mettez à jour ses affectations.');
      let slots: PlanningSlot[];
      if (settings.mode === 'OFFICE') slots = settings.slots.filter((slot) => isScheduledHalf(member.schedule, date, slot.startMinute < 720 ? 'MORNING' : 'AFTERNOON'));
      else {
        if (!assignment) throw new TeamPlanningError('missing_assignment', 'Affectez chaque membre de l’équipe à un cycle pour cette période avant de générer.');
        const cycle = planningCycle(settings, assignment.cycleCode);
        if (!Number.isInteger(assignment.offset) || assignment.offset < 0 || assignment.offset > 83) throw new TeamPlanningError('invalid_cycle_offset', 'Le décalage du cycle doit être un entier de 0 à 83 jours.');
        const index = ((diffDays(cycle.anchorDate, date) + assignment.offset) % cycle.days.length + cycle.days.length) % cycle.days.length;
        slots = settings.slots.filter((slot) => slot.code === cycle.days[index]);
      }
      for (const slot of slots) {
        const shift = { id: `${member.id}:${date}:${slot.code}`, teamId: input.teamId, userId: member.id, date, slotCode: slot.code, positionCode,
          startMinute: slot.startMinute, endMinute: slot.endMinute, endDayOffset: slot.endDayOffset, breakMinutes: slot.breakMinutes, ...(slot.plannedBreaks ? { plannedBreaks: slot.plannedBreaks.map((pause) => ({ ...pause })) } : {}), requiredSkillIds: [...position.skillIds], timeZone: settings.timezone,
          startsAt: resolveCivilTime(date, slot.startMinute, settings.timezone).instant, endsAt: resolveCivilTime(addDays(date, slot.endDayOffset), slot.endMinute, settings.timezone).instant };
        teamShiftMinutes(shift);
        shifts.push(shift);
      }
    }
  }
  return shifts;
}

/** Service au format des contrôles de durée du travail (constat R2), avec
 * les instants réels de ses pauses positionnées (relecture croisée). */
export function workingTimeShift(shift: ShiftBreakTiming & Pick<PlanningShift, 'id' | 'date'>, workedMinutes: number): WorkingTimeShift {
  const interval = teamShiftInterval(shift);
  const breaks = plannedBreakIntervals(shift);
  return { id: shift.id, date: shift.date, start: interval.start, end: interval.end, workedMinutes, breakMinutes: shift.breakMinutes, ...(breaks.length ? { breaks } : {}) };
}

export interface PlanningIssue { code: string; level: 'block' | 'warn'; message: string; date: string; userId?: string; shiftId?: string; slotCode?: string; positionCode?: string; coverageId?: string; firstPublication?: true }
export interface PlanningCoverage { coverageId?: string; startMinute?: number; endMinute?: number; endDayOffset?: number; date: string; slotCode: string; positionCode: string; required: number; assigned: number; available: number; tentative: number; confirmedBelow: boolean; below: boolean }

/** Minimum de personnes distinctes sur chaque portion de l'amplitude réelle.
 * Les relais partagent une borne sans créer de trou. Les compteurs par personne
 * évitent de compter deux fois plusieurs services et survivent à leurs départs.
 * Les pauses non horodatées conservent leur convention de couverture existante. */
function minimumShiftCoverage(shifts: readonly PlanningShift[], availability: ReadonlyMap<string, 'available' | 'pending' | 'unavailable'>,
  requiredStart: number, requiredEnd: number) {
  type Change = { userId: string; certain: boolean; delta: number };
  const changes = new Map<number, Change[]>([[requiredStart, []], [requiredEnd, []]]);
  for (const shift of shifts) {
    const state = availability.get(shift.id);
    if (state !== 'available' && state !== 'pending') continue;
    for (const interval of teamShiftWorkingIntervals(shift)) {
      const start = Math.max(requiredStart, interval.start);
      const end = Math.min(requiredEnd, interval.end);
      if (end <= start) continue;
      for (const [at, delta] of [[start, 1], [end, -1]]) {
        const events = changes.get(at) ?? [];
        events.push({ userId: shift.userId, certain: state === 'available', delta });
        changes.set(at, events);
      }
    }
  }
  const certain = new Map<string, number>();
  const possible = new Map<string, number>();
  const update = (counts: Map<string, number>, userId: string, delta: number) => {
    const count = (counts.get(userId) ?? 0) + delta;
    if (count === 0) counts.delete(userId); else counts.set(userId, count);
  };
  const boundaries = [...changes.keys()].sort((a, b) => a - b);
  let available = Infinity;
  let withReservations = Infinity;
  for (let index = 0; index < boundaries.length - 1; index++) {
    for (const event of changes.get(boundaries[index])!) {
      update(possible, event.userId, event.delta);
      if (event.certain) update(certain, event.userId, event.delta);
    }
    available = Math.min(available, certain.size);
    withReservations = Math.min(withReservations, possible.size);
  }
  // Le minimum certain et le minimum possible peuvent survenir à des heures
  // différentes : additionner deux minima indépendants ferait perdre un relais.
  return { available, tentative: withReservations - available };
}
export interface PlanningSimulation { issues: PlanningIssue[]; coverage: PlanningCoverage[]; canPublish: boolean; totalMinutes: number; shiftCount: number }
const CONFIRMED = new Set(['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING']);
const PENDING = new Set(['PENDING', 'CHANGES_REQUESTED']);

/** Les congés en demi-journées sont intersectés avec les deux dates d'un poste de nuit. */
export function planningShiftAbsence(shift: Pick<PlanningShift, 'date' | 'endDayOffset' | 'timeZone' | 'startsAt' | 'endsAt'>, requests: readonly PresenceRequest[]): 'confirmed' | 'pending' | null {
  // Constat G1 : sans demande, aucune conversion d'horaire.
  if (!requests.length) return null;
  let pending = false;
  const interval = teamShiftInterval(shift);
  for (const date of eachDay(shift.date, addDays(shift.date, shift.endDayOffset))) {
    for (const half of ['MORNING', 'AFTERNOON'] as const) {
      const start = civilTimeToInstant(date, half === 'MORNING' ? 0 : 720, shift.timeZone).getTime() / 60_000;
      const end = civilTimeToInstant(half === 'MORNING' ? date : addDays(date, 1), half === 'MORNING' ? 720 : 0, shift.timeZone).getTime() / 60_000;
      if (interval.start >= end || interval.end <= start) continue;
      const matching = requests.filter((request) => requestCoversHalf(request, date, half));
      if (matching.some((request) => CONFIRMED.has(request.status))) return 'confirmed';
      if (matching.some((request) => PENDING.has(request.status))) pending = true;
    }
  }
  return pending ? 'pending' : null;
}

/** Constat R6 : services publiés que le brouillon remplacerait, dates déjà
 * publiées de la période et instant de référence du délai de prévenance. */
export interface PlanningChangeNotice { previous: readonly PlanningShift[]; publishedDates: ReadonlySet<string>; now: string | Date }

export function simulateTeamPlanning(input: { teamId: string; start: string; end: string; settings: TeamPlanningSettings; revisions?: readonly TeamPlanningRevision[]; coverageDates?: ReadonlySet<string>; asOf?: string | Date; shifts: readonly PlanningShift[]; members: readonly PlanningMember[]; neighbouringShifts?: readonly PlanningShift[]; changeNotice?: PlanningChangeNotice }): PlanningSimulation {
  validatePlanningRange(input.start, input.end);
  const asOf = input.asOf === undefined ? -Infinity : new Date(input.asOf).getTime() / 60_000;
  if (Number.isNaN(asOf)) throw new TeamPlanningError('invalid_instant', 'L’heure de référence du planning est invalide.');
  const settingsFor = (date: string) => input.revisions ? planningSettingsAt(input.revisions, date) : input.settings;
  const clampedSettings = (date: string) => settingsFor(date < input.start ? input.start : date > input.end ? input.end : date);
  const issues: PlanningIssue[] = [];
  const members = new Map(input.members.map((member) => [member.id, member]));
  const availability = new Map<string, 'available' | 'pending' | 'unavailable'>();
  const userIds = new Set(input.shifts.map((shift) => shift.userId));
  const all = [...input.shifts, ...(input.neighbouringShifts ?? []).filter((shift) => userIds.has(shift.userId))];
  const minutesByShift = new Map<string, number>();
  // Un ancien brouillon invalide doit rester consultable et corrigible, sans contribuer aux totaux.
  for (const shift of all) {
    try { minutesByShift.set(shift.id, teamShiftMinutes(shift)); }
    catch (error) {
      if (!(error instanceof TeamPlanningError)) throw error;
      issues.push({ code: error.code, level: 'block', date: shift.date, shiftId: shift.id, userId: shift.userId,
        message: `${error.message} Ce créneau est exclu du volume et de la couverture tant qu’il n’est pas corrigé.` });
      availability.set(shift.id, 'unavailable');
    }
  }
  for (const shift of input.shifts) {
    if (!minutesByShift.has(shift.id)) continue;
    const member = members.get(shift.userId);
    const settings = settingsFor(shift.date);
    let unavailable = false;
    const issue = (code: string, message: string, level: 'warn' | 'block' = 'block') => { issues.push({ code, message, level, date: shift.date, shiftId: shift.id, userId: shift.userId }); if (level === 'block') unavailable = true; };
    const configuredPosition = settings.positions.find((position) => position.code === shift.positionCode);
    if (!settings.slots.some((slot) => slot.code === shift.slotCode) || !configuredPosition) issue('unknown_slot', 'Le poste ou le créneau de ce service n’existe plus dans les paramètres du brouillon. Choisissez-en un avant publication.');
    if (!member || !belongsToPlanningTeam(member, input.teamId, shift.date) || (shift.endDayOffset > 0 && shift.endMinute > 0 && !belongsToPlanningTeam(member, input.teamId, addDays(shift.date, 1)))) issue('outside_membership', 'La personne n’est pas rattachée à l’équipe sur tout le créneau.');
    const skillEndDate = shift.endDayOffset > 0 && shift.endMinute > 0 ? addDays(shift.date, shift.endDayOffset) : shift.date;
    if (member && [...shift.requiredSkillIds, ...(configuredPosition?.skillIds ?? [])].some((id) => !member.skillIds.includes(id) || !skillValidForPeriod(member.skillValidity?.[id], shift.date, skillEndDate))) issue('missing_skill', 'Une compétence requise manque ou n’est pas valable sur toute la durée du service.');
    const scheduled = member ? plannedServiceAvailability(member, shift, settings) : null;
    if (scheduled === 'holiday') issue('holiday', 'Ce créneau est placé sur un jour férié non travaillé pour cette personne.');
    if (scheduled === 'not_scheduled') issue('not_scheduled', 'Ce créneau ne correspond pas au rythme individuel de cette personne.');
    const absence = member ? planningShiftAbsence(shift, member.requests) : null;
    if (absence === 'confirmed') issue('confirmed_absence', 'Une absence confirmée chevauche ce créneau.');
    else if (absence === 'pending') issue('pending_absence', 'Une demande d’absence en attente pourrait libérer ce créneau.', 'warn');
    for (const adjustment of planningShiftDstAdjustments(shift)) issue('dst_adjustment', planningDstAdjustmentMessage(adjustment), 'warn');
    availability.set(shift.id, unavailable ? 'unavailable' : absence === 'pending' ? 'pending' : 'available');
  }
  const draftIds = new Set(input.shifts.map((shift) => shift.id));
  for (const userId of userIds) {
    const shifts = all.filter((shift) => shift.userId === userId && minutesByShift.has(shift.id));
    const intervals = new Map(shifts.map((shift) => [shift.id, teamShiftInterval(shift)]));
    shifts.sort((a, b) => intervals.get(a.id)!.start - intervals.get(b.id)!.start);
    for (let index = 0; index < shifts.length; index++) {
      const shift = shifts[index];
      const settings = settingsFor(shift.date < input.start ? input.start : shift.date > input.end ? input.end : shift.date);
      const interval = intervals.get(shift.id)!;
      for (let previous = index - 1; previous >= 0; previous--) {
        const prior = shifts[previous];
        const priorInterval = intervals.get(prior.id)!;
        if (!draftIds.has(shift.id) && !draftIds.has(prior.id)) continue;
        if (interval.start < priorInterval.end) {
          issues.push({ code: 'overlap', level: 'block', date: shift.date, userId, shiftId: draftIds.has(shift.id) ? shift.id : prior.id, message: 'Deux créneaux de cette personne se chevauchent.' });
          availability.set(shift.id, 'unavailable'); availability.set(prior.id, 'unavailable');
        } else if (previous === index - 1 && !(settings.mode === 'OFFICE' && shift.date === prior.date) && interval.start - priorInterval.end < settings.minRestMinutes) {
          issues.push({ code: 'rest', level: settings.restSeverity === 'BLOCK' ? 'block' : 'warn', date: shift.date, userId, message: 'Le repos entre deux journées est inférieur au seuil configuré.' });
        }
      }
    }
    const weeks = new Map<string, number>();
    for (const shift of shifts) { const week = addDays(shift.date, 1 - isoWeekday(shift.date)); weeks.set(week, (weeks.get(week) ?? 0) + minutesByShift.get(shift.id)!); }
    const focusByWeek = new Map<string, PlanningShift[]>();
    for (const shift of input.shifts) {
      if (shift.userId !== userId) continue;
      const week = addDays(shift.date, 1 - isoWeekday(shift.date));
      const rows = focusByWeek.get(week) ?? []; rows.push(shift); focusByWeek.set(week, rows);
    }
    for (const [week, minutes] of weeks) {
      const focus = focusByWeek.get(week) ?? [];
      const limit = Math.min(...focus.map((shift) => settingsFor(shift.date).maxWeekMinutes));
      const blockingLimitExceeded = focus.some((shift) => settingsFor(shift.date).weeklyHoursSeverity === 'BLOCK' && minutes > settingsFor(shift.date).maxWeekMinutes);
      if (minutes > limit) issues.push({ code: 'weekly_hours', level: blockingLimitExceeded ? 'block' : 'warn', date: week, userId, message: 'Le volume planifié dépasse le plafond hebdomadaire configuré (nuit rattachée à sa date de début).' });
    }
    // Constat R2 : durée quotidienne, jours d'affilée, repos hebdomadaire et
    // pause, avec les mêmes contrôles purs que l'explication d'un remplacement.
    for (const issue of workingTimeIssues({ shifts: shifts.map((shift) => workingTimeShift(shift, minutesByShift.get(shift.id)!)), focusIds: draftIds,
      rulesAt: (date) => workingTimeRules(clampedSettings(date)), timeZoneAt: (date) => clampedSettings(date).timezone })) issues.push({ ...issue, userId });
  }
  // Constat R6 : un service publié qui change, ou un service publié pour la
  // première fois (décision de David), dans le délai de prévenance demande un
  // motif à la publication, jamais un blocage.
  if (input.changeNotice) issues.push(...changeNoticeIssues({ previous: input.changeNotice.previous, next: input.shifts, publishedDates: input.changeNotice.publishedDates,
    now: input.changeNotice.now, noticeDaysAt: (date) => workingTimeRules(clampedSettings(date)).changeNoticeDays, timeZoneAt: (date) => clampedSettings(date).timezone }));
  const coverage: PlanningCoverage[] = [];
  for (const date of eachDay(input.start, input.end)) {
    if (input.coverageDates && !input.coverageDates.has(date)) continue;
    const settings = settingsFor(date);
    const effectiveMembers = input.members.filter((member) => belongsToPlanningTeam(member, input.teamId, date));
    const defaultDayActive = settings.coverageWeekdays.includes(isoWeekday(date)) && !(settings.respectHolidays && effectiveMembers.length > 0 && effectiveMembers.every((member) => member.holidays.has(date)));
    for (const position of settings.positions) for (const slot of settings.slots) {
      const overrides = (settings.coverageOverrides ?? []).filter((override) => override.slotCode === slot.code && override.positionCode === position.code && coverageOverrideApplies(override, date));
      const windows: (PlanningCoverageOverride | undefined)[] = overrides.length ? overrides : defaultDayActive ? [undefined] : [];
      for (const override of windows) {
        const required = override?.required ?? position.minimumBySlot[slot.code] ?? 0;
        if (required === 0) continue;
        const window = coverageWindow(slot, override);
        const startResolution = resolveCivilTime(addDays(date, window.startDayOffset), window.startMinute, settings.timezone);
        const endResolution = resolveCivilTime(addDays(date, window.endDayOffset), window.endMinute, settings.timezone);
        const requiredStart = Math.max(asOf, startResolution.instant.getTime() / 60_000);
        const requiredEnd = endResolution.instant.getTime() / 60_000;
        if (requiredEnd <= requiredStart) continue;
        if (startResolution.adjustment) issues.push({ code: 'dst_adjustment', level: 'warn', date, slotCode: slot.code, positionCode: position.code, ...(override ? { coverageId: override.id } : {}), message: coverageDstMessage(position.label, slot.label, 'start', startResolution.adjustment, window.startMinute, placedCivilMinute(startResolution, window.startMinute, settings.timezone)) });
        if (endResolution.adjustment) issues.push({ code: 'dst_adjustment', level: 'warn', date, slotCode: slot.code, positionCode: position.code, ...(override ? { coverageId: override.id } : {}), message: coverageDstMessage(position.label, slot.label, 'end', endResolution.adjustment, window.endMinute, placedCivilMinute(endResolution, window.endMinute, settings.timezone)) });
        // Un relais après minuit appartient à la date civile suivante. Seule
        // l’intersection réelle avec l’amplitude compte, sans changer sa date.
        const shifts = input.shifts.filter((shift) => {
          if (shift.teamId !== input.teamId || shift.positionCode !== position.code || shift.slotCode !== slot.code) return false;
          // Les lignes affectées restent comptées, même invalides ; seule leur
          // contribution à la couverture est exclue par leur disponibilité.
          if (shift.date === date) return true;
          if (!minutesByShift.has(shift.id)) return false;
          const interval = teamShiftInterval(shift);
          return interval.start < requiredEnd && interval.end > requiredStart;
        });
        const { available, tentative } = minimumShiftCoverage(shifts, availability, requiredStart, requiredEnd);
        const summary: PlanningCoverage = { date, slotCode: slot.code, positionCode: position.code, required, assigned: shifts.length, available, tentative, confirmedBelow: available + tentative < required, below: available < required,
          ...(override ? { coverageId: override.id, startMinute: window.startMinute, endMinute: window.endMinute, endDayOffset: window.endDayOffset } : {}) };
        coverage.push(summary);
        const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')} h ${String(minute % 60).padStart(2, '0')}`;
        const period = override ? ` · ${hhmm(window.startMinute)}–${hhmm(window.endMinute)}${window.endDayOffset ? ' (+1 j)' : ''}` : '';
        if (summary.below) issues.push({ code: summary.confirmedBelow ? 'coverage_confirmed' : 'coverage_pending', level: summary.confirmedBelow && settings.coverageMode === 'BLOCK' ? 'block' : 'warn', date, slotCode: slot.code, positionCode: position.code,
          ...(override ? { coverageId: override.id } : {}),
          message: `${position.label} · ${slot.label}${period} : ${available} disponible${available > 1 ? 's' : ''} pour ${required} requis${tentative > 0 ? ` (${tentative} sous réserve)` : ''}.` });
      }
    }
  }
  return { issues, coverage, canPublish: !issues.some((issue) => issue.level === 'block'), totalMinutes: input.shifts.reduce((sum, shift) => sum + (minutesByShift.get(shift.id) ?? 0), 0), shiftCount: input.shifts.length };
}
