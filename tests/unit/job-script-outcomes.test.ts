// Relecture croisée de la vague 3 (constat X4, lot 17) : un élément en échec
// fait échouer la tâche. Le code de sortie 1 déclenche tempo-alert@ et la
// ligne JobRun FAILED nourrit le bandeau ; aucun des deux ne doit disparaître
// quand un script cesse de signaler ses éléments en échec.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accrualOutcome, emailOutboxOutcome, offboardingOutcome, reminderOutcome,
} from '../../scripts/lib/job-outcomes';
import { trackJobRun } from '../../scripts/lib/job-run';

const mocks = vi.hoisted(() => ({
  jobRunCreate: vi.fn(),
  jobRunUpdate: vi.fn(),
  users: vi.fn(),
  actor: vi.fn(),
  disconnect: vi.fn(),
  accrual: vi.fn(),
  reminders: vi.fn(),
  attendance: vi.fn(),
  outbox: vi.fn(),
  offboard: vi.fn(),
}));
vi.mock('dotenv/config', () => ({}));
vi.mock('@/server/db', () => ({
  db: {
    jobRun: { create: mocks.jobRunCreate, update: mocks.jobRunUpdate },
    user: { findMany: mocks.users, findFirst: mocks.actor },
    $disconnect: mocks.disconnect,
  },
}));
vi.mock('@/server/services/accrual', () => ({ runCurrentMonthlyAccrual: mocks.accrual }));
vi.mock('@/server/services/reminders', () => ({ runAllReminders: mocks.reminders }));
vi.mock('@/server/services/attendance-reminders', () => ({ runAttendanceReminders: mocks.attendance }));
vi.mock('@/server/services/email-outbox', () => ({ drainEmailOutbox: mocks.outbox }));
vi.mock('@/server/services/offboarding', () => ({ offboardUser: mocks.offboard }));

interface ScriptCase {
  job: string;
  load: () => Promise<unknown>;
  /** Prépare un passage avec `failures` élément(s) en échec. */
  arrange: (failures: number) => void;
}

const SCRIPTS: ScriptCase[] = [
  {
    job: 'accrual',
    load: () => import('../../scripts/run-accrual'),
    arrange: (failures) => mocks.accrual.mockResolvedValue({ posted: 3, skipped: 1, failed: failures }),
  },
  {
    job: 'reminders',
    load: () => import('../../scripts/run-reminders'),
    arrange: (failures) => mocks.reminders.mockResolvedValue({ sent: 2, skipped: 0, errors: failures }),
  },
  {
    job: 'attendance-reminders',
    load: () => import('../../scripts/run-attendance-reminders'),
    arrange: (failures) => mocks.attendance.mockResolvedValue({ sent: 4, skipped: 1, errors: failures }),
  },
  {
    job: 'email-outbox',
    load: () => import('../../scripts/run-email-outbox'),
    arrange: (failures) => mocks.outbox.mockResolvedValue({ sent: 1, retried: 2, skipped: 0, expired: 0, failed: failures }),
  },
  {
    job: 'offboarding-sweep',
    load: () => import('../../scripts/run-offboarding-sweep'),
    arrange: (failures) => {
      mocks.users.mockResolvedValue([
        { id: 'user-a', organizationId: 'org-a' },
        { id: 'user-b', organizationId: 'org-b' },
      ]);
      // Sans acteur habilité dans org-b, le départ de user-b échoue.
      mocks.actor.mockImplementation(async ({ where }: { where: { organizationId: string } }) =>
        failures > 0 && where.organizationId === 'org-b' ? null : { id: `actor-${where.organizationId}` });
      mocks.offboard.mockResolvedValue({ cancelledRequests: 0, frozenAccounts: 1, orphanApprovalSteps: 0 });
    },
  },
];

async function runScript(script: ScriptCase) {
  await script.load();
  await vi.waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce());
  expect(mocks.jobRunCreate).toHaveBeenCalledOnce();
  expect(mocks.jobRunCreate.mock.calls[0][0]).toMatchObject({ data: { job: script.job } });
  expect(mocks.jobRunUpdate).toHaveBeenCalledOnce();
  return { exitCode: process.exitCode, data: mocks.jobRunUpdate.mock.calls[0][0].data };
}

describe('conversion du résultat d’une tâche en issue', () => {
  it('un seul élément en échec suffit à faire échouer la tâche', () => {
    expect(accrualOutcome({ posted: 3, skipped: 1, failed: 1 })).toEqual({ summary: { posted: 3, skipped: 1, failed: 1 }, failed: true });
    expect(accrualOutcome({ posted: 3, skipped: 1, failed: 0 })).toEqual({ summary: { posted: 3, skipped: 1, failed: 0 }, failed: false });
    expect(reminderOutcome({ sent: 2, skipped: 0, errors: 1 })).toEqual({ summary: { sent: 2, skipped: 0, errors: 1 }, failed: true });
    expect(reminderOutcome({ sent: 2, skipped: 5, errors: 0 })).toEqual({ summary: { sent: 2, skipped: 5, errors: 0 }, failed: false });
    expect(offboardingOutcome({ pending: 2, ok: 1, failed: 1 })).toEqual({ summary: { pending: 2, ok: 1, failed: 1 }, failed: true });
    expect(offboardingOutcome({ pending: 0, ok: 0, failed: 0 })).toEqual({ summary: { pending: 0, ok: 0, failed: 0 }, failed: false });
  });

  it('courriels : une reprise programmée ou une expiration n’est pas un échec, un envoi abandonné l’est', () => {
    const drained = { sent: 1, retried: 4, skipped: 2, expired: 3, failed: 0 };
    expect(emailOutboxOutcome(drained)).toEqual({ summary: drained, failed: false });
    expect(emailOutboxOutcome({ ...drained, failed: 1 })).toEqual({ summary: { ...drained, failed: 1 }, failed: true });
  });

  it('une issue en échec devient une ligne FAILED et le code de sortie 1', async () => {
    vi.clearAllMocks();
    mocks.jobRunCreate.mockResolvedValue({ id: 'run-1' });
    mocks.jobRunUpdate.mockResolvedValue({ id: 'run-1' });
    const result = await trackJobRun('accrual', async () => accrualOutcome({ posted: 0, skipped: 0, failed: 1 }));
    expect(result).toEqual({ status: 'FAILED', exitCode: 1 });
    expect(mocks.jobRunUpdate.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', errorCode: 'item_failures', summary: { posted: 0, skipped: 0, failed: 1 } });
  });

  it('s’importe sans lancer de tâche ni toucher la base', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    await import('../../scripts/lib/job-outcomes');
    for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
  });
});

describe('issue des scripts de tâches planifiées', () => {
  const exitCode = process.exitCode;
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.jobRunCreate.mockResolvedValue({ id: 'run-1' });
    mocks.jobRunUpdate.mockResolvedValue({ id: 'run-1' });
  });
  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  for (const script of SCRIPTS) {
    it(`${script.job} : un élément en échec rend le code de sortie 1 et une ligne FAILED`, async () => {
      script.arrange(1);
      const { exitCode: code, data } = await runScript(script);
      expect(code, script.job).toBe(1);
      expect(data, script.job).toMatchObject({ status: 'FAILED', errorCode: 'item_failures' });
    });

    it(`${script.job} : sans élément en échec, la tâche réussit`, async () => {
      script.arrange(0);
      const { exitCode: code, data } = await runScript(script);
      expect(code, script.job).toBeUndefined();
      expect(data, script.job).toMatchObject({ status: 'SUCCEEDED', errorCode: null });
    });
  }
});
