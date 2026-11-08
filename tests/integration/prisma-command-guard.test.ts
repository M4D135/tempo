// Les commandes destructives visent un serveur TCP factice : aucun protocole
// PostgreSQL, aucune base réelle, même avant l'ajout de la garde.
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const marker = 'Prisma destructif refusé';
const fakePassword = 'PRISMA_GUARD_SECRET_SYNTHETIQUE';
const cli = resolve('node_modules/prisma/build/index.js');
let server: Server;
let port: number;
let connections = 0;
const url = (database = 'tempo_cli_guard_test', query = '') => `postgresql://tempo:${fakePassword}@127.0.0.1:${port}/${database}${query}`;

function invoke(args: string[], environment = 'dev', databaseUrl = url(), entry = [cli]) {
  return new Promise<{ status: number; output: string }>((done) => {
    execFile(process.execPath, [...entry, ...args], {
      env: { ...process.env, TEMPO_ENV: environment, DATABASE_URL: databaseUrl, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      timeout: 15_000, maxBuffer: 128 * 1024,
    }, (error, stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : -1) : 0, output: stdout + stderr }));
  });
}

describe('garde réelle de la CLI Prisma avant toute connexion', () => {
  beforeAll(async () => {
    server = createServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Serveur factice indisponible.');
    port = address.port;
  });
  beforeEach(() => { connections = 0; });
  afterAll(async () => { if (server) await new Promise<void>((done) => server.close(() => done())); });

  it.each([
    ['prod', 'tempo_prod'], ['staging', 'tempo_staging'],
    ['dev', 'tempo'], ['dev', 'tempo_dev'], ['', 'tempo_cli_guard_test'],
  ])('refuse migrate reset pour %s / %s sans connexion ni secret', async (environment, database) => {
    const result = await invoke(['migrate', 'reset', '--force'], environment, url(database));
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(marker);
    expect(result.output).not.toContain(fakePassword);
    expect(connections).toBe(0);
  }, 20_000);

  it.each([
    ['--config', 'prisma.config.ts', 'migrate', 'reset', '--force'],
    ['migrate', '--config=prisma.config.ts', 'reset', '--force'],
  ])('reconnaît les options de configuration avant la sous-commande (%j)', async (...args) => {
    const result = await invoke(args, 'prod', url('tempo_prod'));
    expect(result.output).toContain(marker);
    expect(result.status).not.toBe(0);
    expect(connections).toBe(0);
  }, 20_000);

  it.each(['migrate dev', 'db push'])('refuse le remplacement de cible par --url pour %s', async (command) => {
    for (const override of [['--url', url('tempo_prod')], [`--url=${url('tempo_prod')}`]]) {
      const result = await invoke([...command.split(' '), ...override]);
      expect(result.output).toContain(marker);
      expect(result.output).not.toContain(fakePassword);
      expect(result.status).not.toBe(0);
      expect(connections).toBe(0);
    }
  }, 40_000);

  it('refuse les paramètres de connexion qui peuvent déplacer la cible', async () => {
    const result = await invoke(['db', 'push', '--force-reset'], 'dev', url('tempo_cli_guard_test', '?host=127.0.0.1'));
    expect(result.output).toContain(marker);
    expect(result.status).not.toBe(0);
    expect(connections).toBe(0);
  }, 20_000);

  it.each([['migrate', 'reset', '--force'], ['migrate', 'dev'], ['db', 'push', '--force-reset']])('laisse atteindre le serveur factice uniquement pour dev / *_test (%j)', async (...args) => {
    const result = await invoke(args, 'dev', url('tempo_cli_guard_test', '?schema=public'));
    // L'échec de connexion est voulu : le serveur détruit chaque socket et ne
    // sait exécuter aucun SQL. La garde, elle, doit avoir accepté cette cible.
    expect(result.status).not.toBe(0);
    expect(result.output).not.toContain(marker);
    expect(connections).toBeGreaterThan(0);
  }, 20_000);

  it.each([['migrate', 'reset', '--help'], ['db', 'push', '--help'], ['validate']])('conserve la commande non destructive %j avec un environnement prod', async (...args) => {
    const result = await invoke(args, 'prod', url('tempo_prod'));
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain(marker);
    expect(connections).toBe(0);
  }, 20_000);

  it('le démarrage local refuse le staging avant de lancer Prisma', async () => {
    const result = await invoke([], 'staging', url('tempo_staging'), ['--import', 'tsx', 'scripts/migrate-dev-db.ts']);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Migration de développement refusée');
    expect(connections).toBe(0);
  }, 20_000);
  it.each(['--help', '--version'])('ne confond pas %s après un argument positionnel avec une demande d’aide', async (flag) => {
    const result = await invoke(['migrate', 'reset', 'argument-ignore-par-prisma', flag, '--force'], 'prod', url('tempo_prod'));
    expect(result.output).toContain(marker);
    expect(result.status).not.toBe(0);
    expect(connections).toBe(0);
  }, 20_000);
});

describe.skipIf(!process.env.DATABASE_URL)('déploiement Prisma préservé sur une base synthétique', () => {
  const table = `prisma_guard_sentinel_${process.pid}`;
  let client: pg.Client;
  let created = false;
  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL!);
    // Le nom horodaté de la gate VPS contient un T majuscule. Ce test ne
    // lance que migrate deploy, jamais une commande destructive.
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || !/^\/[a-zA-Z0-9_]+_test$/.test(target.pathname) || target.search) {
      throw new Error('Ce test exige une base locale *_test sans paramètre de connexion.');
    }
    client = new pg.Client({ connectionString: target.toString() });
    await client.connect();
    await client.query(`CREATE TABLE "${table}" (id integer PRIMARY KEY)`);
    created = true;
    await client.query(`INSERT INTO "${table}" VALUES (1)`);
  });
  afterAll(async () => {
    if (created) await client.query(`DROP TABLE "${table}"`);
    await client?.end();
  });
  it.each(['dev', 'staging', 'prod'])('la voie de déploiement %s conserve la sentinelle de la base *_test', async (environment) => {
    // Seule l'étiquette d'environnement varie : l'URL vise toujours la même
    // base synthétique *_test, jamais une base de staging ou de production.
    const result = await invoke(['migrate', 'deploy'], environment, process.env.DATABASE_URL);
    expect(result.status, result.output).toBe(0);
    expect((await client.query(`SELECT id FROM "${table}"`)).rows).toEqual([{ id: 1 }]);
  }, 20_000);
  it('le démarrage local applique les migrations versionnées sans réinitialiser la base *_test', async () => {
    const result = await invoke([], 'dev', process.env.DATABASE_URL, ['--import', 'tsx', 'scripts/migrate-dev-db.ts']);
    expect(result.status, result.output).toBe(0);
    expect((await client.query(`SELECT id FROM "${table}"`)).rows).toEqual([{ id: 1 }]);
  }, 20_000);
});
