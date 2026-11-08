import type { WorkingTimeSettings } from './working-time-schema';
export type { WorkingTimeSettings } from './working-time-schema';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { civilMinuteOf, resolveCivilTime } from '@/lib/shift-time';

/**
 * Lot 16 (constats R2 et R6) : repères de durée du travail du planning.
 *
 * Valeurs par défaut reprises du Code du travail (rapport H §A, consulté le
 * 2 octobre 2026), appliquées en avertissement quand un paramétrage ne les
 * précise pas (défaut F6). Des accords peuvent y déroger : ce sont des aides
 * à la préparation du planning, jamais une vérification juridique.
 */
export const WORKING_TIME_REFERENCES = {
  /** L3131-1 : repos quotidien de 11 heures consécutives. */
  minRestMinutes: 660,
  /** L3121-20 : 48 heures au cours d'une même semaine. */
  maxWeekMinutes: 2880,
  /** L3121-22 : 44 heures en moyenne sur douze semaines consécutives. */
  maxAverageWeekMinutes: 2640,
  /** L3121-18 : 10 heures de travail effectif par jour (12 h par accord). */
  maxDayMinutes: 600,
  /** L3132-1 : six jours de travail par semaine au plus. */
  maxConsecutiveDays: 6,
  /** L3132-2 : 24 heures de repos hebdomadaire et 11 heures de repos quotidien. */
  minWeeklyRestMinutes: 2100,
  /** L3121-16 : pause dès que le travail quotidien atteint six heures… */
  breakAfterMinutes: 360,
  /** … d'une durée minimale de vingt minutes consécutives. */
  minBreakMinutes: 20,
  /** L3121-47 : délai de prévenance de sept jours à défaut d'accord. */
  changeNoticeDays: 7,
} as const;


type Level = 'warn' | 'block';
export interface WorkingTimeRules {
  maxAverageWeekMinutes: number; averageWeeklyHours: Level;
  maxDayMinutes: number; dayHours: Level;
  maxConsecutiveDays: number; consecutiveDays: Level;
  minWeeklyRestMinutes: number; weeklyRest: Level;
  breakAfterMinutes: number; minBreakMinutes: number; break: Level;
  changeNoticeDays: number;
}
const level = (value: 'WARN' | 'BLOCK' | undefined): Level => value === 'BLOCK' ? 'block' : 'warn';
export function workingTimeRules(settings: WorkingTimeSettings): WorkingTimeRules {
  const reference = WORKING_TIME_REFERENCES;
  return {
    maxAverageWeekMinutes: settings.maxAverageWeekMinutes ?? reference.maxAverageWeekMinutes, averageWeeklyHours: level(settings.averageWeeklyHoursSeverity),
    maxDayMinutes: settings.maxDayMinutes ?? reference.maxDayMinutes, dayHours: level(settings.dayHoursSeverity),
    maxConsecutiveDays: settings.maxConsecutiveDays ?? reference.maxConsecutiveDays, consecutiveDays: level(settings.consecutiveDaysSeverity),
    minWeeklyRestMinutes: settings.minWeeklyRestMinutes ?? reference.minWeeklyRestMinutes, weeklyRest: level(settings.weeklyRestSeverity),
    breakAfterMinutes: settings.breakAfterMinutes ?? reference.breakAfterMinutes, minBreakMinutes: settings.minBreakMinutes ?? reference.minBreakMinutes, break: level(settings.breakSeverity),
    changeNoticeDays: settings.changeNoticeDays ?? reference.changeNoticeDays,
  };
}

/** Fenêtre minimale de lecture autour des services examinés, en jours. */
const MIN_CONTEXT_DAYS = 8;

/**
 * Relecture croisée (constat R2) : jours de services voisins à lire de chaque
 * côté d'une période pour que ses repères restent complets. Huit jours
 * couvrent la semaine civile du repos hebdomadaire ; au-delà, une série de
 * jours d'affilée qui touche la période y reste visible sur au moins
 * repère + 1 jours tant que la fenêtre dépasse le plus grand repère réglé
 * (jusqu'à 31 jours) : elle est donc toujours signalée.
 */
export function workingTimeContextDays(settings: readonly WorkingTimeSettings[]): number {
  const rules = (settings.length ? settings : [{}]).map(workingTimeRules);
  // Onze semaines de chaque côté, l’alignement sur le lundi et la nuit
  // commençant la veille de la première borne nécessitent au plus 84 jours.
  return Math.max(MIN_CONTEXT_DAYS, ...rules.map((rule) => rule.maxConsecutiveDays + 1),
    rules.some((rule) => rule.maxAverageWeekMinutes > 0) ? 84 : 0);
}

/** « 10 h », « 6 h 40 ». */
export function formatWorkingDuration(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest ? `${hours} h ${String(rest).padStart(2, '0')}` : `${hours} h`;
}
const days = (count: number) => `${count} jour${count > 1 ? 's' : ''}`;

export type WorkingTimeIssueCode = 'day_hours' | 'consecutive_days' | 'weekly_rest' | 'break' | 'average_weekly_hours';
export interface WorkingTimeIssue { code: WorkingTimeIssueCode; level: Level; date: string; shiftId?: string; message: string }
/** Service d'une même personne : instants en minutes depuis l'époque, durée
 * travaillée déjà calculée (pause déduite, changement d'heure compris).
 * `breaks` donne les intervalles réels des pauses positionnées. Sans eux, la
 * pause `breakMinutes` est supposée prise d'un seul tenant au milieu du
 * service, et le constat de pause le dit (voir `workingTimeIssues`). */
export interface WorkingTimeShift {
  id: string; date: string; start: number; end: number; workedMinutes: number; breakMinutes: number;
  breaks?: readonly { start: number; end: number }[];
}

interface WorkSegment { start: number; end: number; shift: WorkingTimeShift }
/** Intervalles de travail d'un service, pauses retirées ; `assumed` signale
 * une pause sans horaire placée par hypothèse au milieu du service. */
function workSegments(shift: WorkingTimeShift): { segments: WorkSegment[]; assumed: boolean } {
  const assumed = !shift.breaks?.length && shift.breakMinutes > 0;
  const middle = shift.start + Math.max(0, Math.floor((shift.end - shift.start - shift.breakMinutes) / 2));
  const pauses = assumed ? [{ start: middle, end: middle + shift.breakMinutes }] : [...(shift.breaks ?? [])].sort((a, b) => a.start - b.start);
  const segments: WorkSegment[] = [];
  let cursor = shift.start;
  for (const pause of pauses) {
    if (pause.start > cursor) segments.push({ start: cursor, end: Math.min(pause.start, shift.end), shift });
    cursor = Math.max(cursor, pause.end);
  }
  if (cursor < shift.end) segments.push({ start: cursor, end: shift.end, shift });
  return { segments, assumed };
}

/**
 * Contrôles purs partagés par la simulation du planning et par l'explication
 * d'un remplacement. `shifts` contient tous les services connus de la
 * personne (brouillon et voisins publiés) ; seuls les constats qui touchent
 * un service de `focusIds` sont rendus. Une nuit est rattachée à sa date de
 * début sauf pour la moyenne sur douze semaines, répartie par instants réels.
 */
export function workingTimeIssues(input: {
  shifts: readonly WorkingTimeShift[];
  focusIds: ReadonlySet<string>;
  rulesAt: (date: string) => WorkingTimeRules;
  timeZoneAt: (date: string) => string;
}): WorkingTimeIssue[] {
  const shifts = [...new Map(input.shifts.map((shift) => [shift.id, shift])).values()].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const focus = shifts.filter((shift) => input.focusIds.has(shift.id));
  if (!focus.length) return [];
  const issues: WorkingTimeIssue[] = [];

  // Pause, comme au pointage (attendance-working-time) : la plus longue
  // séquence de travail sans interruption d'au moins `minBreakMinutes`
  // consécutives, mesurée entre instants réels. Pauses positionnées et
  // coupures entre services enchaînés (en bureau, deux demi-journées collées
  // à midi) coupent la séquence si elles sont assez longues ; plus courtes,
  // elles ne comptent pas comme travail mais ne la remettent pas à zéro.
  // Hypothèse explicite : une pause sans horaire est prise d'un seul tenant au
  // milieu de son service ; le constat le signale et invite à la positionner.
  const assumedIds = new Set<string>();
  const segments: WorkSegment[] = [];
  for (const shift of shifts) {
    const own = workSegments(shift);
    if (own.assumed) assumedIds.add(shift.id);
    segments.push(...own.segments);
  }
  segments.sort((a, b) => a.start - b.start || a.end - b.end);
  // Toutes les fenêtres de douze semaines civiles touchées par un service
  // examiné. Les segments réels répartissent nuits, pauses et DST entre les
  // semaines ; un trou dans le planning n’est jamais du travail présumé.
  type AverageWindow = { week: string; timeZone: string; shift: WorkingTimeShift; rules: WorkingTimeRules };
  const windows = new Map<string, AverageWindow>();
  const expandedWeeks = new Set<string>();
  const monday = (date: string) => addDays(date, 1 - isoWeekday(date));
  for (const shift of focus) {
    const rules = input.rulesAt(shift.date);
    if (rules.maxAverageWeekMinutes <= 0) continue;
    const timeZone = input.timeZoneAt(shift.date);
    const first = monday(todayISO(timeZone, new Date(shift.start * 60_000)));
    const last = monday(todayISO(timeZone, new Date(shift.end * 60_000 - 1)));
    for (let touched = first; touched <= last; touched = addDays(touched, 7)) {
      // Les services d’une même semaine et soumis au même repère touchent
      // les mêmes douze fenêtres ; leur premier service reste le témoin.
      const group = `${touched}|${timeZone}|${rules.maxAverageWeekMinutes}|${rules.averageWeeklyHours}`;
      if (expandedWeeks.has(group)) continue;
      expandedWeeks.add(group);
      for (let before = 0; before < 12; before++) {
        const week = addDays(touched, -7 * before);
        const key = `${week}|${timeZone}|${rules.maxAverageWeekMinutes}|${rules.averageWeeklyHours}`;
        if (!windows.has(key)) windows.set(key, { week, timeZone, shift, rules });
      }
    }
  }
  if (windows.size) {
    // Union + sommes préfixes : un chevauchement ne compte pas deux fois et
    // chaque fenêtre est calculée en O(log n), sans relire tous les services.
    const work: { start: number; end: number; before: number }[] = [];
    for (const segment of segments) {
      const previous = work.at(-1);
      if (previous && segment.start <= previous.end) previous.end = Math.max(previous.end, segment.end);
      else work.push({ start: segment.start, end: segment.end, before: 0 });
    }
    let total = 0;
    for (const part of work) { part.before = total; total += part.end - part.start; }
    const cumulative = (at: number) => {
      let low = 0, high = work.length;
      while (low < high) { const middle = (low + high) >>> 1; if (work[middle].end <= at) low = middle + 1; else high = middle; }
      const part = work[low];
      return part ? part.before + Math.max(0, at - part.start) : total;
    };
    const boundaries = new Map<string, number>();
    const boundary = (date: string, timeZone: string) => {
      const key = `${date}|${timeZone}`;
      if (!boundaries.has(key)) boundaries.set(key, resolveCivilTime(date, 0, timeZone).instant.getTime() / 60_000);
      return boundaries.get(key)!;
    };
    const worst = new Map<string, { window: AverageWindow; minutes: number; assumed: boolean }>();
    for (const window of windows.values()) {
      const from = boundary(window.week, window.timeZone), to = boundary(addDays(window.week, 84), window.timeZone);
      const minutes = cumulative(to) - cumulative(from);
      if (minutes <= window.rules.maxAverageWeekMinutes * 12 + 1e-7) continue;
      const key = `${window.timeZone}|${window.rules.maxAverageWeekMinutes}|${window.rules.averageWeeklyHours}`;
      if ((worst.get(key)?.minutes ?? -1) < minutes) worst.set(key, { window, minutes,
        assumed: shifts.some((shift) => assumedIds.has(shift.id) && shift.start < to && shift.end > from) });
    }
    for (const { window, minutes, assumed } of worst.values()) {
      issues.push({ code: 'average_weekly_hours', level: window.rules.averageWeeklyHours, date: window.shift.date, shiftId: window.shift.id,
        message: `Le planning connu totalise ${formatWorkingDuration(minutes)} sur les douze semaines du ${window.week} au ${addDays(window.week, 83)}, soit une moyenne supérieure au repère de ${formatWorkingDuration(window.rules.maxAverageWeekMinutes)} par semaine. Ce calcul porte sur les services planifiés connus.${assumed ? ' Les pauses sans horaire sont supposées prises au milieu du service.' : ''}` });
    }
  }
  const stretches: { minutes: number; shifts: WorkingTimeShift[] }[] = [];
  let previousEnd = -Infinity;
  for (const segment of segments) {
    let stretch = stretches.at(-1);
    if (!stretch || segment.start - previousEnd >= input.rulesAt(segment.shift.date).minBreakMinutes) stretches.push(stretch = { minutes: 0, shifts: [] });
    // Deux services qui se chevauchent (déjà signalés) ne comptent pas deux fois le même temps.
    stretch.minutes += Math.max(0, segment.end - Math.max(segment.start, previousEnd));
    if (!stretch.shifts.includes(segment.shift)) stretch.shifts.push(segment.shift);
    previousEnd = Math.max(previousEnd, segment.end);
  }
  // Un constat par service, sur sa plus longue séquence : le dernier service
  // concerné porte le constat, c'est lui qui prolonge la séquence.
  const longest = new Map<string, { anchor: WorkingTimeShift; minutes: number; shifts: WorkingTimeShift[] }>();
  for (const stretch of stretches) {
    const anchor = stretch.shifts.filter((shift) => input.focusIds.has(shift.id)).at(-1);
    if (!anchor) continue;
    const rules = input.rulesAt(anchor.date);
    if (rules.minBreakMinutes <= 0 || stretch.minutes < rules.breakAfterMinutes) continue;
    if ((longest.get(anchor.id)?.minutes ?? -1) < stretch.minutes) longest.set(anchor.id, { anchor, ...stretch });
  }
  for (const { anchor, minutes, shifts: involved } of [...longest.values()].sort((a, b) => a.anchor.start - b.anchor.start || a.anchor.id.localeCompare(b.anchor.id))) {
    const rules = input.rulesAt(anchor.date);
    const duration = formatWorkingDuration(minutes);
    const subject = involved.length > 1 ? `Services enchaînés sur ${duration}` : minutes >= anchor.workedMinutes ? `Service de ${duration}` : `Séquence de ${duration} de travail dans ce service`;
    const assumed = involved.some((shift) => assumedIds.has(shift.id) && shift.breakMinutes >= rules.minBreakMinutes);
    const hypothesis = !assumed ? '' : involved.length > 1
      ? ' Une pause sans horaire est supposée prise d’un seul tenant au milieu de son service. Positionnez-la pour affiner ce repère.'
      : ' La pause de ce service n’a pas d’horaire : elle est supposée prise d’un seul tenant au milieu du service. Positionnez-la pour affiner ce repère.';
    issues.push({ code: 'break', level: rules.break, date: anchor.date, shiftId: anchor.id,
      message: `${subject} sans pause d’au moins ${rules.minBreakMinutes} minutes consécutives (repère : dès ${formatWorkingDuration(rules.breakAfterMinutes)} de travail).${hypothesis}` });
  }

  // Durée quotidienne, par date de début de service.
  const minutesByDate = new Map<string, number>();
  for (const shift of shifts) minutesByDate.set(shift.date, (minutesByDate.get(shift.date) ?? 0) + shift.workedMinutes);
  for (const date of [...new Set(focus.map((shift) => shift.date))].sort()) {
    const rules = input.rulesAt(date);
    const total = minutesByDate.get(date)!;
    if (rules.maxDayMinutes > 0 && total > rules.maxDayMinutes) issues.push({ code: 'day_hours', level: rules.dayHours, date,
      message: `${formatWorkingDuration(total)} planifiées sur la journée, au-delà du repère de ${formatWorkingDuration(rules.maxDayMinutes)} (nuit rattachée à sa date de début).` });
  }

  // Jours travaillés d'affilée : un constat par série, à son premier jour en trop.
  const focusDates = new Set(focus.map((shift) => shift.date));
  const runs: string[][] = [];
  for (const date of [...new Set(shifts.map((shift) => shift.date))].sort()) {
    const run = runs.at(-1);
    if (run && addDays(run.at(-1)!, 1) === date) run.push(date); else runs.push([date]);
  }
  for (const run of runs) {
    if (!run.some((date) => focusDates.has(date))) continue;
    const index = run.findIndex((date, position) => { const max = input.rulesAt(date).maxConsecutiveDays; return max > 0 && position + 1 > max; });
    if (index < 0) continue;
    const rules = input.rulesAt(run[index]);
    issues.push({ code: 'consecutive_days', level: rules.consecutiveDays, date: run[index],
      message: `${days(run.length)} travaillés d’affilée, au-delà du repère de ${days(rules.maxConsecutiveDays)}.` });
  }

  // Repos hebdomadaire (décision de David sur le constat R2) : chaque semaine
  // civile touchée (lundi 0 h → dimanche 24 h, fuseau de l'équipe, instants
  // réels) contient un repos continu d'au moins `minWeeklyRestMinutes`, dont
  // au moins min(24 h, ce repère) dans la semaine elle-même : un repos qui ne
  // déborde que de quelques heures sur la semaine ne suffit plus. Après le
  // dernier service connu, la personne est présumée au repos (fin d'horizon).
  // Avant le premier, rien n'est présumé : ce repos ne court que depuis le
  // début de la fenêtre de lecture minimale, huit jours avant le premier
  // service examiné (voir `workingTimeContextDays`).
  // Relecture (fin d'horizon) : une semaine voisine sans service examiné est
  // aussi revue quand un service examiné tombe à moins d'un repos complet de
  // ses bornes, car il peut raccourcir le repos présumé à sa publication. Elle
  // n'est signalée que si elle passait sans les services examinés.
  const knownFrom = resolveCivilTime(addDays(focus[0].date, -MIN_CONTEXT_DAYS), 0, input.timeZoneAt(focus[0].date)).instant.getTime() / 60_000;
  const gapsOf = (list: readonly WorkingTimeShift[]) => {
    const busy: { start: number; end: number }[] = [];
    for (const shift of list) {
      const last = busy.at(-1);
      if (last && shift.start <= last.end) last.end = Math.max(last.end, shift.end);
      else busy.push({ start: shift.start, end: shift.end });
    }
    if (!busy.length) return [{ start: knownFrom, end: Infinity }];
    return [{ start: Math.min(knownFrom, busy[0].start), end: busy[0].start }, ...busy.slice(1).map((interval, index) => ({ start: busy[index].end, end: interval.start })), { start: busy.at(-1)!.end, end: Infinity }];
  };
  const gaps = gapsOf(shifts);
  let unexamined: ReturnType<typeof gapsOf> | undefined;
  const weekOf = (date: string) => addDays(date, 1 - isoWeekday(date));
  const weeks = new Map<string, { date: string; neighbour: boolean }>();
  for (const shift of focus) { const week = weekOf(shift.date); if (!weeks.has(week)) weeks.set(week, { date: shift.date, neighbour: false }); }
  for (const shift of focus) {
    const required = input.rulesAt(shift.date).minWeeklyRestMinutes;
    if (required <= 0) continue;
    const timeZone = input.timeZoneAt(shift.date);
    const last = weekOf(todayISO(timeZone, new Date((shift.end + required) * 60_000)));
    for (let week = weekOf(todayISO(timeZone, new Date((shift.start - required) * 60_000))); week <= last; week = addDays(week, 7)) {
      if (!weeks.has(week)) weeks.set(week, { date: shift.date, neighbour: true });
    }
  }
  for (const [week, { date, neighbour }] of [...weeks].sort(([a], [b]) => a.localeCompare(b))) {
    const rules = input.rulesAt(date);
    const required = rules.minWeeklyRestMinutes;
    if (required <= 0) continue;
    const inside = Math.min(1440, required);
    const timeZone = input.timeZoneAt(date);
    const from = resolveCivilTime(week, 0, timeZone).instant.getTime() / 60_000;
    const to = resolveCivilTime(addDays(week, 7), 0, timeZone).instant.getTime() / 60_000;
    const restsOf = (list: ReturnType<typeof gapsOf>) => list.map((gap) => ({ within: Math.min(gap.end, to) - Math.max(gap.start, from), length: gap.end - gap.start })).filter((rest) => rest.within > 0);
    const enough = (list: ReturnType<typeof restsOf>) => list.some((rest) => rest.within >= inside && rest.length >= required);
    const rests = restsOf(gaps);
    if (enough(rests)) continue;
    if (neighbour && !enough(restsOf(unexamined ??= gapsOf(shifts.filter((shift) => !input.focusIds.has(shift.id)))))) continue;
    // Le repos le plus long dans la semaine ; sa durée continue est donnée
    // quand il y tombe assez longuement mais reste trop court au total.
    const best = rests.reduce((top, rest) => rest.within > top.within || (rest.within === top.within && rest.length > top.length) ? rest : top, { within: 0, length: 0 });
    const rule = inside < required ? `${formatWorkingDuration(required)}, dont ${formatWorkingDuration(inside)} dans la semaine` : `${formatWorkingDuration(required)} dans la semaine`;
    const longest = best.within >= inside && best.length > best.within ? `${formatWorkingDuration(best.within)}, au sein d’un repos continu de ${formatWorkingDuration(best.length)}` : formatWorkingDuration(best.within);
    issues.push({ code: 'weekly_rest', level: rules.weeklyRest, date: week, message: `Aucun repos continu d’au moins ${rule} (plus long repos dans la semaine : ${longest}).` });
  }
  return issues;
}

/**
 * Vrai si un service encore à venir commence dans le délai de prévenance.
 * Relecture croisée (constat R6) : le délai se compte en jours civils dans le
 * fuseau de l'équipe, pas en tranches de 24 heures. L'échéance garde l'heure
 * d'horloge de la modification, `noticeDays` jours plus tard, même la semaine
 * d'un changement d'heure ; une heure sautée ce jour-là est reportée juste
 * après le saut, une heure doublée prend sa première occurrence.
 */
export function withinChangeNotice(startsAt: string | Date, now: string | Date, noticeDays: number, timeZone: string): boolean {
  if (noticeDays <= 0) return false;
  const start = new Date(startsAt).getTime();
  const reference = new Date(now).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(reference)) throw new Error('Instant de prévenance invalide.');
  if (start <= reference) return false;
  const instant = new Date(reference);
  const deadline = resolveCivilTime(addDays(todayISO(timeZone, instant), noticeDays), civilMinuteOf(instant, timeZone), timeZone).instant.getTime();
  // Les secondes de l'instant de la modification sont conservées.
  return start < deadline + (reference % 60_000);
}

/**
 * Décision de David sur le constat R6 (D3171-5) : vrai si la date civile d'un
 * service publié pour la première fois tombe entre aujourd'hui inclus et
 * aujourd'hui + `noticeDays` exclus, dans le fuseau de l'équipe. Une date
 * passée (régularisation) n'est jamais concernée.
 */
function withinFirstPublicationNotice(date: string, now: string | Date, noticeDays: number, timeZone: string): boolean {
  if (noticeDays <= 0) return false;
  const reference = new Date(now);
  if (!Number.isFinite(reference.getTime())) throw new Error('Instant de prévenance invalide.');
  const today = todayISO(timeZone, reference);
  return date >= today && date < addDays(today, noticeDays);
}

export function changeNoticeMessage(noticeDays: number, subject: 'planning' | 'publication' | 'replacement'): string {
  if (subject === 'publication') return `Service publié moins de ${days(noticeDays)} avant son début (première publication, délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de cette publication tardive.`;
  return subject === 'planning'
    ? `Service publié modifié moins de ${days(noticeDays)} avant son début (délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de ce changement.`
    : `Ce service commence dans moins de ${days(noticeDays)} : le remplacement intervient dans le délai de prévenance réglé pour l’équipe. Prévenez les personnes concernées et indiquez le motif de ce changement.`;
}

export interface NoticeShift { id: string; userId: string; date: string; startsAt: string | Date; endsAt: string | Date; breakMinutes: number }
export interface ChangeNoticeIssue { code: 'short_notice'; level: 'warn'; date: string; userId: string; shiftId?: string; firstPublication?: true; message: string }

/**
 * Constat R6 : services publiés qui changent dans le délai de prévenance.
 * Un service compte comme inchangé si la même personne garde les mêmes
 * instants et la même pause ; un service retiré, déplacé ou ajouté sur une
 * date déjà publiée est un changement. Décision de David (D3171-5) : un
 * service sans aucune version publiée pour la même personne à la même date
 * est une première publication, signalée avec son propre libellé quand sa
 * date civile tombe dans le délai (voir `withinFirstPublicationNotice`). Un
 * constat par personne et par date, toujours en avertissement motivé ; un
 * changement l'emporte sur une première publication.
 */
export function changeNoticeIssues(input: {
  previous: readonly NoticeShift[]; next: readonly NoticeShift[]; publishedDates: ReadonlySet<string>;
  now: string | Date; noticeDaysAt: (date: string) => number; timeZoneAt: (date: string) => string;
}): ChangeNoticeIssue[] {
  const key = (shift: NoticeShift) => JSON.stringify([shift.userId, new Date(shift.startsAt).toISOString(), new Date(shift.endsAt).toISOString(), shift.breakMinutes]);
  const unmatched = (from: readonly NoticeShift[], against: readonly NoticeShift[]) => {
    const remaining = new Map<string, number>();
    for (const shift of against) remaining.set(key(shift), (remaining.get(key(shift)) ?? 0) + 1);
    return from.filter((shift) => {
      const count = remaining.get(key(shift)) ?? 0;
      if (count > 0) { remaining.set(key(shift), count - 1); return false; }
      return true;
    });
  };
  const changed = [
    ...unmatched(input.previous, input.next).map((shift) => ({ shift, draft: false })),
    ...unmatched(input.next, input.previous).filter((shift) => input.publishedDates.has(shift.date)).map((shift) => ({ shift, draft: true })),
  ].sort((a, b) => a.shift.date.localeCompare(b.shift.date) || a.shift.userId.localeCompare(b.shift.userId) || Number(b.draft) - Number(a.draft));
  const issues = new Map<string, ChangeNoticeIssue>();
  for (const { shift, draft } of changed) {
    const noticeDays = input.noticeDaysAt(shift.date);
    const id = `${shift.userId}|${shift.date}`;
    if (issues.has(id) || !withinChangeNotice(shift.startsAt, input.now, noticeDays, input.timeZoneAt(shift.date))) continue;
    issues.set(id, { code: 'short_notice', level: 'warn', date: shift.date, userId: shift.userId, ...(draft ? { shiftId: shift.id } : {}), message: changeNoticeMessage(noticeDays, 'planning') });
  }
  const publishedDays = new Set(input.previous.map((shift) => `${shift.userId}|${shift.date}`));
  for (const shift of [...input.next].sort((a, b) => a.date.localeCompare(b.date) || a.userId.localeCompare(b.userId) || new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime() || a.id.localeCompare(b.id))) {
    const id = `${shift.userId}|${shift.date}`;
    const noticeDays = input.noticeDaysAt(shift.date);
    if (issues.has(id) || publishedDays.has(id) || !withinFirstPublicationNotice(shift.date, input.now, noticeDays, input.timeZoneAt(shift.date))) continue;
    issues.set(id, { code: 'short_notice', level: 'warn', date: shift.date, userId: shift.userId, shiftId: shift.id, firstPublication: true, message: changeNoticeMessage(noticeDays, 'publication') });
  }
  return [...issues.values()].sort((a, b) => a.date.localeCompare(b.date) || a.userId.localeCompare(b.userId));
}

/** Message d'aide quand un réglage s'écarte des repères du Code du travail.
 * Aucun réglage n'est refusé : un accord applicable peut le justifier. */
export function workingTimeSettingNotices(settings: WorkingTimeSettings & { minRestMinutes: number; maxWeekMinutes: number }): string[] {
  const reference = WORKING_TIME_REFERENCES;
  const rules = workingTimeRules(settings);
  const notices: string[] = [];
  const check = 'Vérifiez qu’un accord ou une dérogation applicable à l’équipe le permet.';
  if (settings.minRestMinutes < reference.minRestMinutes) notices.push(`Le repos quotidien réglé (${formatWorkingDuration(settings.minRestMinutes)}) est inférieur au repère de 11 heures consécutives du Code du travail (article L3131-1). ${check}`);
  if (settings.maxWeekMinutes > reference.maxWeekMinutes) notices.push(`Le volume hebdomadaire réglé (${formatWorkingDuration(settings.maxWeekMinutes)}) dépasse le repère de 48 heures du Code du travail (article L3121-20). ${check}`);
  if (rules.maxAverageWeekMinutes === 0 || rules.maxAverageWeekMinutes > reference.maxAverageWeekMinutes) notices.push(`${rules.maxAverageWeekMinutes === 0 ? 'Le repère de moyenne sur douze semaines est désactivé' : `La moyenne hebdomadaire réglée (${formatWorkingDuration(rules.maxAverageWeekMinutes)}) dépasse le repère de 44 heures sur douze semaines consécutives`} (article L3121-22). ${check}`);
  if (rules.maxDayMinutes === 0 || rules.maxDayMinutes > reference.maxDayMinutes) notices.push(`${rules.maxDayMinutes === 0 ? 'Le repère de durée quotidienne est désactivé' : `La durée quotidienne réglée (${formatWorkingDuration(rules.maxDayMinutes)}) dépasse le repère de 10 heures`} : le Code du travail prévoit 10 heures par jour, jusqu’à 12 heures par accord (articles L3121-18 et L3121-19). ${check}`);
  if (rules.maxConsecutiveDays === 0 || rules.maxConsecutiveDays > reference.maxConsecutiveDays) notices.push(`${rules.maxConsecutiveDays === 0 ? 'Le repère de jours travaillés d’affilée est désactivé' : `Le nombre de jours d’affilée réglé (${rules.maxConsecutiveDays}) dépasse le repère de 6 jours`} : le Code du travail limite le travail à six jours par semaine (article L3132-1). ${check}`);
  if (rules.minWeeklyRestMinutes < reference.minWeeklyRestMinutes) notices.push(`${rules.minWeeklyRestMinutes === 0 ? 'Le repère de repos hebdomadaire est désactivé' : `Le repos hebdomadaire réglé (${formatWorkingDuration(rules.minWeeklyRestMinutes)}) est inférieur au repère de 35 heures`} : le Code du travail prévoit 24 heures consécutives auxquelles s’ajoutent les 11 heures de repos quotidien (article L3132-2). ${check}`);
  if (rules.minBreakMinutes < reference.minBreakMinutes || rules.breakAfterMinutes > reference.breakAfterMinutes) notices.push(`${rules.minBreakMinutes === 0 ? 'Le repère de pause est désactivé' : `La pause réglée (${rules.minBreakMinutes} minutes dès ${formatWorkingDuration(rules.breakAfterMinutes)} de travail) est en deçà du repère`} : le Code du travail prévoit une pause d’au moins 20 minutes consécutives dès 6 heures de travail (article L3121-16). ${check}`);
  if (rules.changeNoticeDays < reference.changeNoticeDays) notices.push(`${rules.changeNoticeDays === 0 ? 'Le délai de prévenance est désactivé' : `Le délai de prévenance réglé (${days(rules.changeNoticeDays)}) est inférieur au repère de 7 jours`} : le Code du travail prévoit 7 jours à défaut d’accord pour un changement d’horaires (article L3121-47). ${check}`);
  return notices;
}
