import { skillValidOn } from './skills-validity';
// Simulation de couverture d'équipe : que se passe-t-il si cette absence
// est posée ? Pur et déterministe — les données sont chargées en amont.

import { eachDay, formatDayMonthFr, rangesOverlap } from '@/lib/dates';
import { isoWeekday } from '@/lib/dates';
import type { ScheduleDay } from './duration';

export type AlertLevel = 'info' | 'warn' | 'block';

export interface CoverageAlert {
  level: AlertLevel;
  code: string;
  message: string;
}

export interface MemberAbsence {
  startDate: string;
  endDate: string;
  status: 'PENDING' | 'APPROVED' | 'CANCELLATION_PENDING' | 'SHORTEN_PENDING';
  startPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
}

export interface CoverageMember {
  id: string;
  displayName: string;
  schedule: ScheduleDay[];
  /** Dates civiles fériées pour le site du membre. */
  holidays?: string[];
  plannedHalves?: Record<string, Partial<Record<'MORNING' | 'AFTERNOON', boolean>>>;
  absences: MemberAbsence[];
  /** Bornes civiles inclusives du rattachement à l'équipe simulée. */
  activeFrom?: string | null;
  activeUntil?: string | null;
}

export interface CoverageInput {
  startDate: string;
  endDate: string;
  requesterId: string;
  requesterStartPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  requesterEndPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  members: CoverageMember[];
  team: {
    name: string;
    minimumAvailable: number;
    /** ABSOLUTE par défaut pour préserver les règles historiques. */
    thresholdType?: 'ABSOLUTE' | 'PERCENT';
    minimumAvailablePercent?: number;
    mode: 'OFF' | 'WARN' | 'BLOCK';
  } | null;
  /** Compétences détenues par le demandeur, avec les détenteurs actifs. */
  skills: Array<{
    name: string;
    minimumAvailable: number;
    mode: 'OFF' | 'WARN' | 'BLOCK';
    holderIds: string[];
    holderValidity?: Record<string, unknown>;
    requesterValidity?: unknown;
  }>;
  sensitivePeriods: Array<{
    title: string;
    startDate: string;
    endDate: string;
    mode: 'OFF' | 'WARN' | 'BLOCK';
  }>;
}

export interface CoverageDay {
  date: string;
  part: 'MORNING' | 'AFTERNOON';
  scheduled: number; // membres censés travailler sur cette demi-journée
  absent: number;    // dont absents (demande simulée incluse)
  available: number;
  absentNames: string[];
}

export interface CoverageResult {
  days: CoverageDay[];
  worst: CoverageDay | null;
  /** Nombre maximal de collègues (hors demandeur) absents en même temps. */
  maxConcurrentAbsences: number;
  alerts: CoverageAlert[];
  blocked: boolean;
}

function absenceCoversPart(
  date: string,
  part: CoverageDay['part'],
  startDate: string,
  endDate: string,
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON' = 'FULL',
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON' = 'FULL',
): boolean {
  if (date < startDate || date > endDate) return false;
  if (startDate === endDate) {
    return startPart === 'FULL' || startPart === part;
  }
  if (date === startDate && startPart === 'AFTERNOON') return part === 'AFTERNOON';
  if (date === endDate && endPart === 'MORNING') return part === 'MORNING';
  return true;
}

function absentOn(member: CoverageMember, date: string, part: CoverageDay['part']): boolean {
  return member.absences.some((absence) => absenceCoversPart(
    date,
    part,
    absence.startDate,
    absence.endDate,
    absence.startPart,
    absence.endPart,
  ));
}

function worksOn(member: CoverageMember, date: string, part: CoverageDay['part']): boolean {
  if (member.activeFrom && date < member.activeFrom) return false;
  if (member.activeUntil && date > member.activeUntil) return false;
  const published = member.plannedHalves?.[date]?.[part];
  if (published !== undefined) return published;
  if (member.holidays?.includes(date)) return false;
  const sched = member.schedule.find((d) => d.weekday === isoWeekday(date));
  if (!sched?.working) return false;
  return part === 'MORNING' ? sched.morningWorking : sched.afternoonWorking;
}

/**
 * Agrège les simulations indépendantes de plusieurs équipes. Une règle bloquante
 * dans une seule équipe bloque la demande entière.
 */
export function mergeCoverageResults(results: readonly CoverageResult[]): CoverageResult {
  if (results.length === 0) {
    return {
      days: [],
      worst: null,
      maxConcurrentAbsences: 0,
      alerts: [],
      blocked: false,
    };
  }

  const days = results.flatMap((result) => result.days);
  const worst = days.reduce<CoverageDay | null>((current, day) => {
    if (!current) return day;
    if (day.available !== current.available) {
      return day.available < current.available ? day : current;
    }
    const currentRatio = current.scheduled > 0
      ? current.available / current.scheduled
      : 1;
    const dayRatio = day.scheduled > 0 ? day.available / day.scheduled : 1;
    return dayRatio < currentRatio ? day : current;
  }, null);

  const uniqueAlerts = new Map<string, CoverageAlert>();
  for (const result of results) {
    for (const alert of result.alerts) {
      if (alert.code === 'coverage_ok') continue;
      uniqueAlerts.set(`${alert.level}:${alert.code}:${alert.message}`, alert);
    }
  }
  const alerts = [...uniqueAlerts.values()];
  if (alerts.length === 0 && days.length > 0) {
    alerts.push({
      level: 'info',
      code: 'coverage_ok',
      message: results.length > 1
        ? 'La couverture reste suffisante dans toutes les équipes concernées.'
        : 'La couverture de l’équipe reste suffisante sur toute la période.',
    });
  }

  return {
    days,
    worst,
    maxConcurrentAbsences: Math.max(
      0,
      ...results.map((result) => result.maxConcurrentAbsences),
    ),
    alerts,
    blocked: results.some((result) => result.blocked),
  };
}

function formatSlot(date: string, part: CoverageDay['part']): string {
  return `${formatDayMonthFr(date)} ${part === 'MORNING' ? 'matin' : 'après-midi'}`;
}

export function minimumRequiredForTeamSlot(
  team: NonNullable<CoverageInput['team']>,
  scheduled: number,
): number {
  if (team.thresholdType === 'PERCENT') {
    const percent = Math.min(100, Math.max(0, team.minimumAvailablePercent ?? 0));
    return Math.ceil(Math.max(0, scheduled) * percent / 100);
  }
  return Math.max(0, Math.trunc(team.minimumAvailable));
}

export function simulateCoverage(input: CoverageInput): CoverageResult {
  const { startDate, endDate, requesterId, members, team, skills, sensitivePeriods } = input;
  const alerts: CoverageAlert[] = [];
  const days: CoverageDay[] = [];
  const requester = members.find((member) => member.id === requesterId);
  let maxConcurrentAbsences = 0;

  for (const date of eachDay(startDate, endDate)) {
    for (const part of ['MORNING', 'AFTERNOON'] as const) {
      // Une demi-journée non touchée par la demande ne doit pas devenir le
      // « point bas » de la simulation.
      if (!absenceCoversPart(
        date,
        part,
        startDate,
        endDate,
        input.requesterStartPart,
        input.requesterEndPart,
      )) continue;
      if (requester && !worksOn(requester, date, part)) continue;

      const working = members.filter((member) => worksOn(member, date, part));
      if (working.length === 0) continue;
      const absentMembers = working.filter((member) => (
        member.id === requesterId
          ? true
          : absentOn(member, date, part)
      ));
      const others = absentMembers.filter((member) => member.id !== requesterId);
      maxConcurrentAbsences = Math.max(maxConcurrentAbsences, others.length);
      days.push({
        date,
        part,
        scheduled: working.length,
        absent: absentMembers.length,
        available: working.length - absentMembers.length,
        absentNames: others.map((member) => member.displayName),
      });
    }
  }

  const worst = days.reduce<CoverageDay | null>(
    (acc, d) => (acc === null || d.available < acc.available ? d : acc),
    null,
  );

  // Couverture minimale d'équipe. Le seuil en pourcentage est recalculé pour
  // chaque demi-journée, car l'effectif planifié peut varier entre matin et
  // après-midi. L'alerte retient le déficit le plus important.
  const teamBreach = team && team.mode !== 'OFF'
    ? days
        .map((day) => ({
          day,
          required: minimumRequiredForTeamSlot(team, day.scheduled),
        }))
        .filter(({ day, required }) => required > 0 && day.available < required)
        .sort((left, right) => {
          const deficit =
            (right.required - right.day.available)
            - (left.required - left.day.available);
          if (deficit !== 0) return deficit;
          const leftRatio = left.day.scheduled > 0
            ? left.day.available / left.day.scheduled
            : 1;
          const rightRatio = right.day.scheduled > 0
            ? right.day.available / right.day.scheduled
            : 1;
          return leftRatio - rightRatio;
        })[0]
    : undefined;

  if (team && team.mode !== 'OFF' && teamBreach) {
    const { day, required } = teamBreach;
    const availableLabel =
      `${day.available} personne${day.available > 1 ? 's' : ''} ` +
      `disponible${day.available > 1 ? 's' : ''} sur ${day.scheduled}`;
    const expectedLabel = team.thresholdType === 'PERCENT'
      ? `${team.minimumAvailablePercent ?? 0} % de l’effectif planifié, soit ${required} personne${required > 1 ? 's' : ''}`
      : `${required} personne${required > 1 ? 's' : ''}`;
    alerts.push({
      level: team.mode === 'BLOCK' ? 'block' : 'warn',
      code: 'team_coverage',
      message:
        `L'équipe ${team.name} passerait à ${availableLabel} ` +
        `le ${formatSlot(day.date, day.part)} (minimum attendu : ${expectedLabel}).`,
    });
  } else if (maxConcurrentAbsences > 0) {
    alerts.push({
      level: 'info',
      code: 'concurrent_absences',
      message:
        maxConcurrentAbsences === 1
          ? 'Un autre membre de l’équipe sera déjà absent sur une partie de cette période.'
          : `${maxConcurrentAbsences} autres membres de l’équipe seront déjà absents sur une partie de cette période.`,
    });
  }

  // Compétences critiques
  const memberById = new Map(members.map((m) => [m.id, m]));
  for (const skill of skills) {
    if (skill.mode === 'OFF') continue;
    let worstRemaining = Infinity;
    let worstDate: string | null = null;
    let worstPart: CoverageDay['part'] = 'MORNING';
    for (const d of days) {
      if (!skillValidOn(skill.requesterValidity, d.date)) continue;
      const remaining = skill.holderIds.reduce((sum, id) => {
        if (id === requesterId || !skillValidOn(skill.holderValidity?.[id], d.date)) return sum;
        const holder = memberById.get(id);
        // Un détenteur hors de l'équipe simulée compte comme disponible.
        if (!holder) return sum + 1;
        if (!worksOn(holder, d.date, d.part)) return sum;
        return sum + (absentOn(holder, d.date, d.part) ? 0 : 1);
      }, 0);
      if (remaining < worstRemaining) {
        worstRemaining = remaining;
        worstDate = d.date;
        worstPart = d.part;
      }
    }
    if (worstDate !== null && worstRemaining < skill.minimumAvailable) {
      alerts.push({
        level: skill.mode === 'BLOCK' ? 'block' : 'warn',
        code: 'skill_coverage',
        message:
          worstRemaining === 0
            ? `Cette absence laisserait l'équipe sans personne référente pour ${skill.name} (le ${formatSlot(worstDate, worstPart)}).`
            : `Il ne resterait que ${worstRemaining} personne${worstRemaining > 1 ? 's' : ''} pour ${skill.name} le ${formatSlot(worstDate, worstPart)} (minimum : ${skill.minimumAvailable}).`,
      });
    }
  }

  // Périodes sensibles
  for (const p of sensitivePeriods) {
    if (p.mode === 'OFF') continue;
    if (rangesOverlap(startDate, endDate, p.startDate, p.endDate)) {
      alerts.push({
        level: p.mode === 'BLOCK' ? 'block' : 'warn',
        code: 'sensitive_period',
        message: `Cette période couvre « ${p.title} » — une vigilance particulière est attendue.`,
      });
    }
  }

  if (alerts.length === 0 && days.length > 0) {
    alerts.push({
      level: 'info',
      code: 'coverage_ok',
      message: 'La couverture de l’équipe reste suffisante sur toute la période.',
    });
  }

  return {
    days,
    worst,
    maxConcurrentAbsences,
    alerts,
    blocked: alerts.some((a) => a.level === 'block'),
  };
}
