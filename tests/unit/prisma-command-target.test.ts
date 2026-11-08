import { describe, expect, it } from 'vitest';
import { assertPrismaCommandTarget } from '@/server/domain/prisma-command-target';

const databaseUrl = 'postgresql://tempo:synthetic_secret@127.0.0.1:54330/tempo_guard_test';
const env = { TEMPO_ENV: 'dev', DATABASE_URL: databaseUrl };
const reset = ['migrate', 'reset', '--force'];

describe('cible des commandes Prisma qui peuvent réinitialiser les données', () => {
  it.each(['migrate reset', 'migrate dev', 'db push'])('autorise %s sur une base test locale explicite', (command) => {
    expect(assertPrismaCommandTarget(command.split(' '), env)).toEqual({ command, databaseName: 'tempo_guard_test', hostname: '127.0.0.1' });
  });
  it.each(['localhost', '[::1]'])('accepte le loopback %s et les options sans changement de cible', (host) => {
    expect(assertPrismaCommandTarget(reset, { ...env, DATABASE_URL: `postgres://u:p@${host}/tempo_guard_test?schema=public&connect_timeout=2` })).toBeDefined();
  });
  it.each(['tempo', 'tempo_dev', 'tempo_prod', 'tempo_staging', 'tempo_test/other', 'tempo_test%00', '%2Ftempo_test'])('refuse la base %s', (name) => {
    expect(() => assertPrismaCommandTarget(reset, { ...env, DATABASE_URL: `postgresql://u:p@127.0.0.1/${name}` })).toThrow('Prisma destructif refusé');
  });
  it.each(['192.168.1.114', 'db.example.invalid', '127.0.0.2'])('refuse l’hôte %s sans aucune connexion', (host) => {
    expect(() => assertPrismaCommandTarget(reset, { ...env, DATABASE_URL: `postgresql://u:p@${host}/tempo_guard_test` })).toThrow('Prisma destructif refusé');
  });
  it.each(['host', 'hostaddr', 'port', 'dbname', 'database', 'socket', 'options', 'service', '%68ost', 'Host'])('refuse le paramètre de connexion %s', (key) => {
    expect(() => assertPrismaCommandTarget(reset, { ...env, DATABASE_URL: `${databaseUrl}?${key}=synthetic_secret` })).toThrow('Prisma destructif refusé');
  });
  it.each([undefined, '', 'prod', 'staging', 'unknown'])('exige un environnement dev explicite (%s)', (environment) => {
    expect(() => assertPrismaCommandTarget(reset, { ...env, TEMPO_ENV: environment })).toThrow('Prisma destructif refusé');
  });
  it.each([undefined, '', 'synthetic_secret', 'postgresql://u:synthetic_secret@127.0.0.1/%ZZ', 'mysql://u:synthetic_secret@localhost/tempo_guard_test'])('refuse une URL absente ou invalide sans la recopier (%s)', (url) => {
    try { assertPrismaCommandTarget(reset, { ...env, DATABASE_URL: url }); expect.fail('La cible aurait dû être refusée.'); }
    catch (error) { expect(String(error)).toContain('Prisma destructif refusé'); expect(String(error)).not.toContain('synthetic_secret'); }
  });
  it.each(['migrate deploy', 'migrate status', 'migrate diff', 'generate', 'validate', 'format'])('préserve %s sans imposer de cible de test', (command) => {
    expect(assertPrismaCommandTarget(command.split(' '), { TEMPO_ENV: 'prod' })).toBeUndefined();
  });
  it.each([['--url', databaseUrl], [`--url=${databaseUrl}`]])('exige une cible unique via DATABASE_URL (%j)', (...override) => {
    expect(() => assertPrismaCommandTarget(['db', 'push', ...override], env)).toThrow('retirez --url');
  });
  it('ne traite pas une valeur d’option comme un drapeau d’aide', () => {
    expect(() => assertPrismaCommandTarget(['migrate', 'dev', '--name', '--help'], { ...env, TEMPO_ENV: 'prod' })).toThrow('Prisma destructif refusé');
    expect(() => assertPrismaCommandTarget(['migrate', 'reset', '--', '--help'], { ...env, TEMPO_ENV: 'prod' })).toThrow('Prisma destructif refusé');
    expect(() => assertPrismaCommandTarget(['migrate', 'reset', '--help=false'], { ...env, TEMPO_ENV: 'prod' })).toThrow('Prisma destructif refusé');
  });
  it('ne masque pas --url après un argument positionnel de db push', () => {
    expect(() => assertPrismaCommandTarget(['db', 'push', 'extra', '--url', databaseUrl], env)).toThrow('retirez --url');
  });
  it('ne confond pas la valeur de --config avec une commande', () => {
    expect(assertPrismaCommandTarget(['--config', 'migrate', 'validate'], {})).toBeUndefined();
    expect(() => assertPrismaCommandTarget(['--config', 'prisma.config.ts', 'migrate', '--config=prisma.config.ts', 'reset'], { ...env, TEMPO_ENV: 'prod' })).toThrow('Prisma destructif refusé');
  });
});
