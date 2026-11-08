// Lot 17 (suite du constat X4) : la cadence attendue de chaque tâche vient des
// minuteurs systemd du dépôt. Lecture des fichiers de deploy/vps/ admise : ils
// ne s'exécutent pas hors du VPS.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  JOB_SCHEDULES, TRACKED_JOBS, parseOnCalendar, previousOccurrence, type JobName,
} from '@/server/domain/job-schedule';

const DIR = 'deploy/vps';
// Applicateur Caddy partagé avec une autre application : pas une tâche Tempo.
const NOT_TEMPO_TASKS = ['caddy-shared-apply.timer'];
const read = (file: string) => readFileSync(`${DIR}/${file}`, 'utf8');
const directive = (text: string, key: string) => new RegExp(`^${key}=(.+)$`, 'm').exec(text)?.[1]?.trim() ?? null;
const minutes = (value: string) => {
  const match = /^(\d+)(s|min|m)?$/.exec(value);
  if (!match) throw new Error(`durée illisible : ${value}`);
  const amount = Number(match[1]);
  return match[2] === 'min' || match[2] === 'm' ? amount : amount / 60;
};
const at = (iso: string) => new Date(iso);

describe('table des cadences et minuteurs du dépôt', () => {
  const timers = readdirSync(DIR).filter((file) => file.endsWith('.timer'));
  const tempoTimers = timers.filter((file) => !NOT_TEMPO_TASKS.includes(file));

  it('a une entrée par minuteur Tempo, et un minuteur par entrée', () => {
    expect(timers.filter((file) => NOT_TEMPO_TASKS.includes(file))).toEqual(NOT_TEMPO_TASKS);
    const fromTimers = tempoTimers.map((file) => file.replace(/\.timer$/, '')).sort();
    const fromTable = Object.values(JOB_SCHEDULES).map((schedule) => schedule.unit).sort();
    expect(fromTable).toEqual(fromTimers);
    for (const [name, schedule] of Object.entries(JOB_SCHEDULES)) expect(schedule.unit).toBe(`tempo-${name}`);
  });

  it('reprend exactement OnCalendar, couvre le délai aléatoire et la durée maximale de l’unité', () => {
    for (const schedule of Object.values(JOB_SCHEDULES)) {
      const timer = read(`${schedule.unit}.timer`);
      expect(directive(timer, 'OnCalendar'), schedule.unit).toBe(schedule.onCalendar);
      const delay = directive(timer, 'RandomizedDelaySec');
      if (delay) expect(minutes(delay), schedule.unit).toBeLessThan(schedule.graceMinutes);
      const service = read(`${schedule.unit}.service`);
      expect(minutes(directive(service, 'TimeoutStartSec')!), schedule.unit).toBe(schedule.timeoutMinutes);
    }
  });

  it('suit en base exactement les tâches dont l’unité lance un script TypeScript', () => {
    for (const [name, schedule] of Object.entries(JOB_SCHEDULES) as Array<[JobName, (typeof JOB_SCHEDULES)[JobName]]>) {
      const execStart = directive(read(`${schedule.unit}.service`), 'ExecStart')!;
      const runner = read(/deploy\/vps\/([a-z-]+\.sh)$/.exec(execStart)![1]);
      const script = /pnpm exec tsx (scripts\/[a-z-]+\.ts)/.exec(runner)?.[1] ?? null;
      expect(script, schedule.unit).toBe(schedule.script);
      expect((TRACKED_JOBS as readonly string[]).includes(name), schedule.unit).toBe(script !== null);
      if (script) expect(existsSync(script), script).toBe(true);
    }
  });

  it('comprend chaque cadence de la table et refuse les formes inconnues', () => {
    for (const schedule of Object.values(JOB_SCHEDULES)) expect(() => parseOnCalendar(schedule.onCalendar)).not.toThrow();
    expect(parseOnCalendar('*:0/5')).toEqual({ kind: 'every', minutes: 5 });
    expect(parseOnCalendar('Sun *-*-* 04:30:00 Europe/Paris')).toEqual({ kind: 'calendar', month: null, day: null, isoWeekday: 7, minute: 270 });
    for (const unsupported of ['daily', '*:0/7', '*-*-31 01:00:00 Europe/Paris', '*-*-* 03:30:00', '*-*-* 03:30:00 UTC']) {
      expect(() => parseOnCalendar(unsupported), unsupported).toThrow('Cadence non prise en charge');
    }
  });
});

describe('dernière heure prévue', () => {
  it('toutes les cinq minutes', () => {
    expect(previousOccurrence({ kind: 'every', minutes: 5 }, at('2026-10-05T08:04:59Z'))).toEqual(at('2026-10-05T08:00:00Z'));
    expect(previousOccurrence({ kind: 'every', minutes: 5 }, at('2026-10-05T08:05:00Z'))).toEqual(at('2026-10-05T08:05:00Z'));
  });

  it('chaque jour, à l’heure de Paris, la veille si l’heure n’est pas passée', () => {
    const daily = parseOnCalendar(JOB_SCHEDULES.reminders.onCalendar);
    expect(previousOccurrence(daily, at('2026-10-05T06:30:00Z'))).toEqual(at('2026-10-05T06:00:00Z'));
    expect(previousOccurrence(daily, at('2026-10-05T05:59:00Z'))).toEqual(at('2026-10-04T06:00:00Z'));
    expect(previousOccurrence(daily, at('2026-12-05T07:30:00Z'))).toEqual(at('2026-12-05T07:00:00Z'));
  });

  it('le dimanche, le premier du mois et le 1er janvier', () => {
    expect(previousOccurrence(parseOnCalendar(JOB_SCHEDULES['restore-test'].onCalendar), at('2026-10-07T12:00:00Z'))).toEqual(at('2026-10-04T02:30:00Z'));
    expect(previousOccurrence(parseOnCalendar(JOB_SCHEDULES.accrual.onCalendar), at('2026-10-05T08:30:00Z'))).toEqual(at('2026-09-30T23:30:00Z'));
    expect(previousOccurrence(parseOnCalendar(JOB_SCHEDULES.closeout.onCalendar), at('2026-10-05T08:30:00Z'))).toEqual(at('2026-10-05T02:05:00Z'));
    expect(previousOccurrence(parseOnCalendar(JOB_SCHEDULES.closeout.onCalendar), at('2027-01-01T03:05:00Z'))).toEqual(at('2027-01-01T03:05:00Z'));
  });

  it('aux changements d’heure : heure sautée ignorée, heure doublée à sa première occurrence', () => {
    const sweep = parseOnCalendar(JOB_SCHEDULES['offboarding-sweep'].onCalendar);
    expect(previousOccurrence(sweep, at('2027-03-28T02:00:00Z'))).toEqual(at('2027-03-28T01:45:00Z'));
    expect(previousOccurrence(sweep, at('2026-10-25T03:00:00Z'))).toEqual(at('2026-10-25T02:45:00Z'));
    const skipped = parseOnCalendar('*-*-* 02:45:00 Europe/Paris');
    expect(previousOccurrence(skipped, at('2027-03-28T02:00:00Z'))).toEqual(at('2027-03-27T01:45:00Z'));
    expect(previousOccurrence(skipped, at('2026-10-25T03:00:00Z'))).toEqual(at('2026-10-25T00:45:00Z'));
  });

  it('les quatre sauvegardes quotidiennes et le retour au jour précédent', () => {
    const backups = parseOnCalendar(JOB_SCHEDULES.backup.onCalendar);
    expect(previousOccurrence(backups, at('2026-10-05T10:45:00Z'))).toEqual(at('2026-10-05T10:30:00Z'));
    expect(previousOccurrence(backups, at('2026-10-04T22:29:00Z'))).toEqual(at('2026-10-04T16:30:00Z'));
    expect(previousOccurrence(backups, at('2026-12-05T05:30:00Z'))).toEqual(at('2026-12-05T05:30:00Z'));
    expect(() => parseOnCalendar('*-*-* 00,24:30:00 Europe/Paris')).toThrow();
  });
});
