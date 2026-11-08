import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { JOB_SCHEDULES } from '@/server/domain/job-schedule';
import { parseTimerStates, scheduledJob, timerCommand } from '@/server/domain/scheduled-tasks';
import { assessJobHealth, parseDisabledJobs } from '@/server/domain/job-runs';
import type { SafeUser } from '@/server/auth';

const mocks = vi.hoisted(() => ({
  commands: [] as string[][], enabled: false, active: false, operator: true, fail: false,
  audit: vi.fn(), lock: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: (_file: string, args: string[], _options: unknown, cb: (error: Error | null, stdout?: string, stderr?: string) => void) => {
  mocks.commands.push(args);
  if (args.includes('show')) return cb(null, `Id=tempo-backup.timer\nLoadState=loaded\nUnitFileState=${mocks.enabled ? 'enabled' : 'disabled'}\nActiveState=${mocks.active ? 'active' : 'inactive'}\n`, '');
  if (mocks.fail) return cb(new Error('private system error'));
  mocks.enabled = args.includes('enable'); mocks.active = mocks.enabled;
  cb(null, '', '');
} }));
vi.mock('@/server/db', () => ({ db: {
  user: { findFirst: async () => mocks.operator ? { id: 'admin' } : null },
  $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({ $executeRaw: mocks.lock }),
} }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
import { getScheduledTasks, setScheduledTask } from '@/server/services/scheduled-tasks';

const actor = { id: 'admin', organizationId: 'org', isSuperAdmin: true } as SafeUser;
const input = { job: 'backup', enabled: true, expectedEnabled: false, expectedActive: false, confirmed: true };
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => {
  vi.stubEnv('TEMPO_ENV', 'prod'); vi.stubEnv('TEMPO_JOB_CONTROL', 'systemd');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  mocks.commands = []; mocks.enabled = false; mocks.active = false; mocks.operator = true; mocks.fail = false;
  mocks.audit.mockClear(); mocks.lock.mockClear();
});
afterEach(() => { vi.unstubAllEnvs(); Object.defineProperty(process, 'platform', platform); });

describe('pilotage explicite des tâches automatiques', () => {
  it('lit les états sans lancer ni activer de tâche', async () => {
    const state = await getScheduledTasks(actor);
    expect(state.tasks.find((t) => t.job === 'backup')).toMatchObject({ enabled: false, active: false, available: true });
    expect(mocks.commands).toHaveLength(1); expect(mocks.commands[0]).toContain('show');
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it('active après confirmation, vérifie le résultat et conserve intention et résultat', async () => {
    await setScheduledTask(actor, input);
    expect(mocks.commands[1]).toEqual(['--user', 'enable', '--now', 'tempo-backup.timer']);
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.audit.mock.calls.map(([event]) => event.action)).toEqual(['scheduled_task.requested', 'scheduled_task.changed']);
  });
  it('désactive le timer sans arrêter directement une exécution en cours', async () => {
    mocks.enabled = true; mocks.active = true;
    await setScheduledTask(actor, { ...input, enabled: false, expectedEnabled: true, expectedActive: true, confirmed: false });
    expect(mocks.commands[1]).toEqual(['--user', 'disable', '--now', 'tempo-backup.timer']);
  });
  it('refuse un acteur révoqué avant toute lecture du système', async () => {
    mocks.operator = false;
    await expect(setScheduledTask(actor, input)).rejects.toMatchObject({ code: 'forbidden' });
    expect(mocks.commands).toHaveLength(0);
  });
  it.each(['dev', 'staging'])('aucun accès au gestionnaire depuis %s', async (env) => {
    vi.stubEnv('TEMPO_ENV', env);
    await expect(setScheduledTask(actor, input)).rejects.toMatchObject({ code: 'unavailable' });
    expect(mocks.commands).toHaveLength(0);
  });
  it('refuse les unités arbitraires, absence de confirmation et activation hors site', async () => {
    for (const bad of [{ ...input, job: 'backup; id' }, { ...input, confirmed: false }, { ...input, job: 'backup-offsite' }]) {
      await expect(setScheduledTask(actor, bad)).rejects.toThrow();
    }
    expect(mocks.commands).toHaveLength(0);
    expect(() => scheduledJob('__proto__')).toThrow();
    expect(() => timerCommand('tempo.service', true)).toThrow();
  });
  it('détecte un changement concurrent sans l’écraser', async () => {
    mocks.enabled = true;
    await expect(setScheduledTask(actor, input)).rejects.toMatchObject({ code: 'conflict' });
    expect(mocks.commands).toHaveLength(1);
  });
  it('un échec système ne devient jamais un succès et ne révèle pas sa sortie', async () => {
    mocks.fail = true;
    await expect(setScheduledTask(actor, input)).rejects.toMatchObject({ code: 'task_control_failed' });
    expect(mocks.audit.mock.calls.at(-1)?.[0].action).toBe('scheduled_task.unconfirmed');
  });
  it('une unité manquante ou masquée ne devient pas implicitement disponible', () => {
    const states = parseTimerStates('Id=tempo-backup.timer\nLoadState=masked\nUnitFileState=masked\nActiveState=inactive');
    expect(states).toHaveLength(Object.keys(JOB_SCHEDULES).length);
    expect(states.every((state) => !state.available)).toBe(true);
  });
  it('masque uniquement le retard d’une tâche explicitement arrêtée, jamais son échec', () => {
    const now = new Date('2026-10-05T12:00:00Z');
    const base = { now, monitoringSince: new Date('2020-01-01T00:00:00Z'), disabledJobs: parseDisabledJobs('accrual,retention'), runs: {} };
    expect(assessJobHealth(base).some((alert) => alert.job === 'accrual')).toBe(false);
    const runs = { accrual: { latest: { status: 'FAILED' as const, startedAt: now, errorCode: 'failure' } } };
    expect(assessJobHealth({ ...base, runs })).toContainEqual(expect.objectContaining({ job: 'accrual', kind: 'failed' }));
    expect(() => parseDisabledJobs('acruall')).toThrow();
  });
});
