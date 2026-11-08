import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ organizations: vi.fn(), purge: vi.fn(), globalPurge: vi.fn(), disconnect: vi.fn() }));
vi.mock('dotenv/config', () => ({}));
vi.mock('@/server/db', () => ({ db: { organization: { findMany: mocks.organizations }, $disconnect: mocks.disconnect } }));
vi.mock('@/server/services/retention', () => ({ runRetentionPurge: mocks.purge, runGlobalRetentionPurge: mocks.globalPurge }));

describe('commande de rétention', () => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.organizations.mockResolvedValue([{ id: 'org-a', name: 'Organisation synthétique' }]);
    mocks.purge.mockResolvedValue({ purged: { notifications: 1, auditEvents: 2, requests: 3, messages: 4, sessions: 5, accountRequests: 6 } });
    mocks.globalPurge.mockResolvedValue({ purged: { auditEvents: 7, jobRuns: 2 } });
  });
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it('transmet --dry-run au service et annonce une simulation', async () => {
    process.argv = ['node', 'scripts/run-retention.ts', '--dry-run'];
    await import('../../scripts/run-retention');
    await vi.waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce());
    expect(mocks.purge).toHaveBeenCalledWith('org-a', { dryRun: true });
    expect(mocks.globalPurge).toHaveBeenCalledWith({ dryRun: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Simulation'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('5 sessions expirées, 6 demandes de compte à purger'));
    // Lot 17 : le suivi des tâches de plus de 90 jours entre dans la purge.
    expect(console.log).toHaveBeenCalledWith('Suivi des tâches planifiées : 2 exécutions de plus de 90 jours à purger.');
    expect(console.log).toHaveBeenCalledWith('Total : 30 lignes à purger (simulation).');
  });

  it('refuse une option inconnue avant toute purge, même si --dry-run est mal orthographié', async () => {
    process.argv = ['node', 'scripts/run-retention.ts', '--dryrun'];
    await import('../../scripts/run-retention');
    await vi.waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce());
    expect(mocks.purge).not.toHaveBeenCalled();
    expect(mocks.globalPurge).not.toHaveBeenCalled();
    expect(mocks.organizations).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
