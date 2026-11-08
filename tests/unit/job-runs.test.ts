// Lot 17 (suite du constat X4) : règles pures du bandeau de supervision —
// échec, interruption, retard, absence, et aucune fausse alerte au démarrage.
import { describe, expect, it } from 'vitest';
import {
  assessJobHealth, describeJobAlert, jobErrorCode, sanitizeJobSummary, type JobAlert, type JobRunSnapshot,
} from '@/server/domain/job-runs';
import { JOB_SCHEDULES, TRACKED_JOBS, type TrackedJobName } from '@/server/domain/job-schedule';

const at = (iso: string) => new Date(iso);
// Lundi 5 octobre 2026, 10:30 à Paris.
const NOW = at('2026-10-05T08:30:00Z');
const ok = (startedAt: string): JobRunSnapshot => ({ latest: { status: 'SUCCEEDED', startedAt: at(startedAt), errorCode: null } });
// Chaque tâche suivie a tourné à son dernier créneau échu (marge déduite).
const healthy: Record<TrackedJobName, JobRunSnapshot> = {
  accrual: ok('2026-09-30T23:30:10Z'),
  'attendance-reminders': ok('2026-10-05T08:00:20Z'),
  'shift-swap-expiry': ok('2026-10-05T08:00:20Z'),
  closeout: ok('2026-10-05T02:05:05Z'),
  'email-outbox': ok('2026-10-05T08:00:10Z'),
  'offboarding-sweep': ok('2026-10-05T01:50:00Z'),
  projection: ok('2026-10-01T00:10:00Z'),
  recharge: ok('2026-10-04T23:50:00Z'),
  reminders: ok('2026-10-05T06:03:00Z'),
  retention: ok('2026-10-05T02:30:00Z'),
};
const SINCE_LONG_AGO = at('2025-12-01T00:00:00Z');
const format = (value: Date) => value.toISOString();

describe('santé des tâches planifiées', () => {
  it('ne signale rien quand la table est vide (installation neuve)', () => {
    expect(assessJobHealth({ now: NOW, monitoringSince: null, runs: {} })).toEqual([]);
  });

  it('ne signale rien quand chaque tâche a tourné à l’heure', () => {
    expect(assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs: healthy })).toEqual([]);
  });

  it('ne compte pas comme manquant un créneau antérieur au début du suivi', () => {
    // Suivi démarré ce matin à 09:00 (Paris) : rappels de 08:00, acquisition du
    // 1er et clôture du 1er janvier n'avaient aucune chance d'être enregistrés.
    const runs = { 'email-outbox': healthy['email-outbox'], 'attendance-reminders': healthy['attendance-reminders'], 'shift-swap-expiry': healthy['shift-swap-expiry'] };
    expect(assessJobHealth({ now: NOW, monitoringSince: at('2026-10-05T07:00:00Z'), runs })).toEqual([]);
  });

  it('signale un échec, depuis le premier échec qui suit le dernier succès, avec son code', () => {
    const runs = { ...healthy, accrual: { latest: { status: 'FAILED' as const, startedAt: at('2026-10-01T00:00:00Z'), errorCode: 'item_failures' }, failingSince: at('2026-09-30T23:30:00Z') } };
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs });
    expect(alerts).toEqual([{ job: 'accrual', kind: 'failed', since: at('2026-09-30T23:30:00Z'), lastAttemptAt: at('2026-10-01T00:00:00Z'), errorCode: 'item_failures' }]);
    const text = describeJobAlert(alerts[0], format);
    expect(text).toMatchObject({ severity: 'danger', title: 'Tâche « Acquisition mensuelle des droits » : en échec' });
    expect(text.detail).toContain('depuis le 2026-09-30T23:30:00.000Z');
    expect(text.detail).toContain('code item_failures');
    expect(text.action).toContain('shared/log/tempo-accrual.log');
    expect(text.action).toContain('systemctl --user start tempo-accrual.service');
  });

  it('signale une tâche qui n’a pas tourné à l’heure prévue, une fois la marge passée', () => {
    const late = { ...healthy, reminders: ok('2026-10-04T06:02:00Z') };
    // 07:59 UTC : la marge de deux heures après 08:00 (Paris) n'est pas écoulée.
    expect(assessJobHealth({ now: at('2026-10-05T07:59:00Z'), monitoringSince: SINCE_LONG_AGO, runs: { ...late, 'email-outbox': ok('2026-10-05T07:25:00Z'), 'attendance-reminders': ok('2026-10-05T07:25:00Z') } })).toEqual([]);
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs: late });
    expect(alerts).toEqual([{ job: 'reminders', kind: 'late', expectedAt: at('2026-10-05T06:00:00Z'), lastStartedAt: at('2026-10-04T06:02:00Z') }]);
    const text = describeJobAlert(alerts[0], format);
    expect(text).toMatchObject({ severity: 'warning', title: 'Tâche « Rappels quotidiens » : pas exécutée à l’heure prévue' });
    expect(text.detail).toBe('Prévue le 2026-10-05T06:00:00.000Z, elle n’a pas tourné depuis le 2026-10-04T06:02:00.000Z.');
    expect(text.action).toContain('list-timers');
  });

  it('signale une tâche toutes les cinq minutes arrêtée depuis plus d’une demi-heure', () => {
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs: { ...healthy, 'email-outbox': ok('2026-10-05T07:55:00Z') } });
    expect(alerts).toEqual([{ job: 'email-outbox', kind: 'late', expectedAt: at('2026-10-05T08:00:00Z'), lastStartedAt: at('2026-10-05T07:55:00Z') }]);
  });

  it('signale l’absence de toute exécution d’une tâche depuis le début du suivi', () => {
    const { retention: _omitted, ...runs } = healthy;
    void _omitted;
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs });
    expect(alerts).toEqual([{ job: 'retention', kind: 'late', expectedAt: at('2026-10-05T02:30:00Z'), lastStartedAt: null }]);
    expect(describeJobAlert(alerts[0], format).detail).toContain('depuis le début du suivi');
  });

  it('signale une exécution restée en cours au-delà de la durée maximale de l’unité', () => {
    const running = (startedAt: string): JobRunSnapshot => ({ latest: { status: 'RUNNING', startedAt: at(startedAt), errorCode: null } });
    // Acquisition : 30 minutes au plus, plus dix de marge.
    expect(assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs: { ...healthy, accrual: running('2026-10-05T07:55:00Z') } })).toEqual([]);
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs: { ...healthy, accrual: running('2026-10-05T07:45:00Z') } });
    expect(alerts).toEqual([{ job: 'accrual', kind: 'interrupted', since: at('2026-10-05T07:45:00Z') }]);
    expect(describeJobAlert(alerts[0], format).severity).toBe('danger');
  });

  it('accorde chaque titre avec « tâche », quel que soit le genre du libellé (relecture)', () => {
    // « Rappels quotidiens : pas exécutée » ou « Balayage des départs :
    // interrompue » accordaient un participe féminin singulier à un nom
    // masculin : le titre nomme la tâche, à qui l'état s'accorde.
    const alerts: JobAlert[] = TRACKED_JOBS.flatMap((job): JobAlert[] => [
      { job, kind: 'failed', since: NOW, lastAttemptAt: NOW, errorCode: null },
      { job, kind: 'interrupted', since: NOW },
      { job, kind: 'late', expectedAt: NOW, lastStartedAt: null },
    ]);
    for (const alert of alerts) {
      expect(describeJobAlert(alert, format).title, `${alert.job} ${alert.kind}`).toMatch(new RegExp(`^Tâche « ${JOB_SCHEDULES[alert.job].label} » : (en échec|interrompue|pas exécutée à l’heure prévue)$`));
    }
    expect(describeJobAlert({ job: 'offboarding-sweep', kind: 'interrupted', since: NOW }, format).title).toBe('Tâche « Balayage des départs » : interrompue');
  });

  it('place les échecs avant les retards et n’affirme jamais de conformité', () => {
    const runs = { ...healthy, reminders: ok('2026-10-04T06:02:00Z'), retention: { latest: { status: 'FAILED' as const, startedAt: at('2026-10-05T02:30:00Z'), errorCode: null } } };
    const alerts = assessJobHealth({ now: NOW, monitoringSince: SINCE_LONG_AGO, runs });
    expect(alerts.map((alert) => [alert.job, alert.kind])).toEqual([['retention', 'failed'], ['reminders', 'late']]);
    for (const alert of alerts) expect(JSON.stringify(describeJobAlert(alert, format))).not.toMatch(/conform/i);
  });
});

describe('résumé et code d’erreur sans donnée personnelle', () => {
  it('ne garde que des compteurs nommés', () => {
    expect(sanitizeJobSummary({ sent: 3, failed: 0, email: 'lea.martin@example.test', ratio: Number.NaN, nested: { count: 1 }, 'mauvaise clé': 2 })).toEqual({ sent: 3, failed: 0 });
  });

  it('rend le nom et le code technique, jamais le message', () => {
    expect(jobErrorCode(new Error('Échec pour lea.martin@example.test'))).toBe('Error');
    expect(jobErrorCode(Object.assign(new Error('x'), { name: 'PrismaClientKnownRequestError', code: 'P2002' }))).toBe('PrismaClientKnownRequestError:P2002');
    expect(jobErrorCode({ name: 'Nom avec espaces', code: 'lea@example.test' })).toBe('Error');
    expect(jobErrorCode('chaîne libre')).toBe('Error');
  });
});
