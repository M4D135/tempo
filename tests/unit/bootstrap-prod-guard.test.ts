import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), disconnect: vi.fn(), empty: vi.fn(), hash: vi.fn() }));
vi.mock('dotenv/config', () => ({}));
vi.mock('@/server/db', () => ({ db: { $transaction: mocks.transaction, $disconnect: mocks.disconnect } }));
vi.mock('@/server/auth-password', () => ({ hashPassword: mocks.hash }));
vi.mock('../../scripts/lib/deployment-data', () => ({ assertBusinessDatabaseEmpty: mocks.empty }));

describe('bootstrap de production explicitement autorisé', () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  let temporary: string;
  let credentialsFile: string;
  let tx: Record<string, { create: ReturnType<typeof vi.fn>; createMany: ReturnType<typeof vi.fn> } | ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    temporary = mkdtempSync(join(tmpdir(), 'tempo-bootstrap-test-'));
    credentialsFile = join(temporary, 'initial.credentials');
    vi.stubEnv('TEMPO_ENV', 'prod');
    vi.stubEnv('TEMPO_BOOTSTRAP_CREDENTIALS_FILE', credentialsFile);
    vi.stubEnv('TEMPO_ADMIN_EMAIL', 'synthetic@example.invalid');
    vi.stubEnv('TEMPO_PLATFORM_ADMIN_EMAIL', 'synthetic@example.invalid');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.empty.mockResolvedValue(undefined);
    mocks.hash.mockResolvedValue('synthetic-password-hash');
    tx = Object.fromEntries(['organization', 'dailyMessage', 'holidayCalendar', 'site', 'workSchedule', 'leaveType', 'leavePolicy', 'user', 'aclRole', 'userAclRole', 'auditEvent'].map((name) => [name, {
      create: vi.fn().mockResolvedValue({ id: `${name}-synthetic` }), createMany: vi.fn().mockResolvedValue({ count: 1 }),
    }]));
    tx.$executeRawUnsafe = vi.fn().mockResolvedValue(0);
    tx.$queryRawUnsafe = vi.fn().mockResolvedValue([]);
    mocks.transaction.mockImplementation(async (callback) => callback(tx));
    process.argv = ['node', 'scripts/bootstrap-prod.ts', '--initialize-empty-production'];
    process.exitCode = undefined;
  });

  afterEach(() => {
    rmSync(temporary, { recursive: true, force: true });
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function run() {
    await import('../../scripts/bootstrap-prod');
    await vi.waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce());
  }

  it('refuse toute invocation implicite avant la transaction', async () => {
    process.argv = ['node', 'scripts/bootstrap-prod.ts'];
    await run();
    expect(process.exitCode).toBe(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(existsSync(credentialsFile)).toBe(false);
  });

  it('refuse les données préexistantes sans fichier ni création métier', async () => {
    mocks.empty.mockRejectedValue(new Error('Initialisation refusée : données préexistantes.'));
    await run();
    expect(process.exitCode).toBe(1);
    expect(existsSync(credentialsFile)).toBe(false);
    expect(mocks.empty).toHaveBeenCalledWith(tx);
    expect((tx.organization as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });

  it('crée organisation, admin et ACL dans la même transaction et conserve le secret uniquement dans un nouveau fichier privé', async () => {
    await run();
    expect(process.exitCode).toBeUndefined();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable', timeout: 30_000 });
    expect((tx.userAclRole as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledTimes(2);
    expect((tx.aclRole as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledTimes(4);
    expect((tx.auditEvent as { create: ReturnType<typeof vi.fn> }).create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'organization.initialized' }) }));
    expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);
    const credentials = JSON.parse(readFileSync(credentialsFile, 'utf8')) as { email: string; password: string };
    expect(credentials.password.length).toBe(16);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(credentials.password));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(credentials.email));
  });

  it('ne remplace jamais un fichier d’identifiants existant', async () => {
    writeFileSync(credentialsFile, 'existing-private-file', { mode: 0o600 });
    await run();
    expect(process.exitCode).toBe(1);
    expect(readFileSync(credentialsFile, 'utf8')).toBe('existing-private-file');
    expect((tx.organization as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled();
  });

  it('retire les identifiants créés si la transaction de provisionnement échoue', async () => {
    (tx.aclRole as { create: ReturnType<typeof vi.fn> }).create.mockRejectedValue(new Error('synthetic-sensitive-identity-in-driver-error'));
    await run();
    expect(process.exitCode).toBe(1);
    expect(existsSync(credentialsFile)).toBe(false);
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('synthetic-sensitive-identity'));
  });
});
