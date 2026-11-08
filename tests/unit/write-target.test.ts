// Rapport G §11 : les scripts d'écriture nomment leur cible et exigent une
// confirmation explicite hors base de développement locale.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { confirmWriteTarget } from '../../scripts/lib/write-target';

const run = promisify(execFile);
const PROD_URL = 'postgresql://tempo_prod:mot-de-passe-secret@127.0.0.1:1/tempo_prod';

describe('confirmation de la cible des scripts d’écriture', () => {
  it('laisse passer une base de développement locale sans confirmation', () => {
    const lines: string[] = [];
    confirmWriteTarget('TEMPO_CONFIRM_X', { TEMPO_ENV: 'dev', DATABASE_URL: 'postgresql://tempo:tempo@127.0.0.1:54330/tempo_dev' }, (line) => lines.push(line));
    expect(lines).toEqual(['Cible : dev, base tempo_dev sur 127.0.0.1.']);
  });

  it('refuse la production sans confirmation, et une confirmation pour un autre environnement', () => {
    const quiet = () => {};
    expect(() => confirmWriteTarget('TEMPO_CONFIRM_X', { TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL }, quiet)).toThrow('TEMPO_CONFIRM_X=prod');
    expect(() => confirmWriteTarget('TEMPO_CONFIRM_X', { TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL, TEMPO_CONFIRM_X: 'staging' }, quiet)).toThrow('TEMPO_CONFIRM_X=prod');
    expect(() => confirmWriteTarget('TEMPO_CONFIRM_X', { TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL, TEMPO_CONFIRM_X: 'prod' }, quiet)).not.toThrow();
  });

  it('n’affiche jamais les identifiants de connexion', () => {
    const lines: string[] = [];
    confirmWriteTarget('TEMPO_CONFIRM_X', { TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL, TEMPO_CONFIRM_X: 'prod' }, (line) => lines.push(line));
    expect(lines.join('\n')).toBe('Cible : prod, base tempo_prod sur 127.0.0.1.');
  });

  it.each([
    ['scripts/reset-non-admin-passwords.ts', 'TEMPO_CONFIRM_PASSWORD_RESET'],
    ['scripts/normalize-platform-admin.ts', 'TEMPO_CONFIRM_PLATFORM_ADMIN'],
    ['scripts/migrate-acl.ts', 'TEMPO_CONFIRM_ACL_MIGRATION'],
    ['scripts/configure-sauge-activities.ts', 'TEMPO_CONFIRM_SAUGE_ACTIVITIES'],
    ['scripts/repair-transferred-requests.ts', 'TEMPO_CONFIRM_TRANSFER_REPAIR'],
  ])('%s s’arrête avant toute écriture sans %s', async (script, variable) => {
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production' as const, TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL,
      TEMPO_RESET_PASSWORD: 'motdepasse-essai', TEMPO_PLATFORM_ADMIN_EMAIL: 'plateforme@example.test',
    };
    const failure = await run('pnpm', ['exec', 'tsx', script], { env }).then(() => null, (error: { code: number; stdout: string; stderr: string }) => error);
    expect(failure?.code).toBe(1);
    const output = `${failure?.stdout}${failure?.stderr}`;
    expect(output).toContain(`${variable}=prod`);
    expect(output).not.toContain('mot-de-passe-secret');
    expect(output).not.toMatch(/ECONNREFUSED|connect/i);
  }, 30_000);

  it('la réparation des demandes transférées refuse --apply sans confirmation et toute option inconnue (décision 5)', async () => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production' as const, TEMPO_ENV: 'prod', DATABASE_URL: PROD_URL };
    const attempt = (args: string[]) => run('pnpm', ['exec', 'tsx', 'scripts/repair-transferred-requests.ts', ...args], { env })
      .then(() => null, (error: { code: number; stdout: string; stderr: string }) => error);
    const refused = await attempt(['--apply']);
    expect(refused?.code).toBe(1);
    expect(`${refused?.stdout}${refused?.stderr}`).toContain('TEMPO_CONFIRM_TRANSFER_REPAIR=prod');
    const unknown = await attempt(['--appliquer']);
    expect(unknown?.code).toBe(1);
    const output = `${unknown?.stdout}${unknown?.stderr}`;
    expect(output).toContain('Option inconnue');
    // L'option est refusée avant de nommer ou de joindre la base.
    expect(output).not.toContain('Cible :');
    for (const text of [output, `${refused?.stdout}${refused?.stderr}`]) {
      expect(text).not.toContain('mot-de-passe-secret');
      expect(text).not.toMatch(/ECONNREFUSED|connect/i);
    }
  }, 30_000);
});
