// Constat X4 : chaque tâche planifiée prévient en cas d'échec. Les fichiers de
// deploy/vps ne s'exécutent pas hors du VPS : leur lecture est l'exception admise,
// et le script d'alerte est exécuté ici avec un faux HOME.
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const jobs = ['accrual', 'closeout', 'offboarding-sweep', 'projection', 'reminders', 'retention', 'attendance-reminders', 'email-outbox', 'backup', 'backup-offsite', 'restore-test'];

describe('alerte d’échec des tâches planifiées', () => {
  it.each(jobs)('tempo-%s.service déclenche l’alerte en cas d’échec', (job) => {
    expect(read(`deploy/vps/tempo-${job}.service`)).toMatch(/^\[Unit\][\s\S]*^OnFailure=tempo-alert@%n\.service$[\s\S]*^\[Service\]/m);
  });
  it('installe l’unité gabarit sans traiter un arrêt volontaire comme une anomalie', () => {
    expect(read('deploy/vps/tempo-alert@.service')).toContain('ExecStart=%h/apps/tempo/current/deploy/vps/job-alert.sh %i');
    const install = read('deploy/vps/install.sh');
    expect(install.indexOf('cp deploy/vps/tempo-alert@.service "$UNIT_DIR/"')).toBeGreaterThan(0);
    expect(install.indexOf('cp deploy/vps/tempo-alert@.service')).toBeLessThan(install.lastIndexOf('systemctl --user daemon-reload'));
    expect(install).not.toContain("Attention : minuteur(s) Tempo inactif(s)");
    expect(install).toContain("Administration → Tâches automatiques");
  });

  async function alert(env: string | null) {
    const home = mkdtempSync(join(tmpdir(), 'tempo-alert-'));
    const received: string[] = [];
    const server = createServer((req, res) => { let body = ''; req.on('data', (chunk) => { body += chunk; }); req.on('end', () => { received.push(`${req.url} ${body}`); res.end('ok'); }); });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as { port: number }).port;
    if (env !== null) { mkdirSync(join(home, '.config/tempo'), { recursive: true }); writeFileSync(join(home, '.config/tempo/alert.env'), env.replace('PORT', String(port))); }
    try {
      const result = await run('bash', [resolve(process.cwd(), 'deploy/vps/job-alert.sh'), 'tempo-accrual.service'], { env: { ...process.env, HOME: home } });
      return { ...result, received };
    } finally { server.close(); }
  }

  it('sans adresse fournie : une ligne au journal, rien ne sort', async () => {
    const result = await alert(null);
    expect(result.stderr).toContain('tempo-alert: échec de l’unité tempo-accrual.service'.replace('’', "'"));
    expect(result.received).toEqual([]);
  });
  it('avec une adresse hors dépôt : un signal sortant, valeur lue sans interprétation du shell', async () => {
    const result = await alert('TEMPO_ALERT_URL=http://127.0.0.1:PORT/hook$HOME?x=`id`\n');
    expect(result.received).toHaveLength(1);
    expect(result.received[0]).toMatch(/^\/hook\$HOME\?x=(`id`|%60id%60) unit=tempo-accrual\.service&host=/);
  });
  // Relecture de la décision 3 : la release active (install.sh) ne contient que
  // le standalone et deploy/vps, sans scripts/ ni dépendances, et la base de
  // production exige TEMPO_ENV=prod (src/server/db.ts). La notification interne
  // part donc du checkout des tâches (sync-jobs-checkout.sh), avec ces deux clés.
  it('lance la notification interne depuis le checkout des tâches, avec la cible de base déclarée', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'tempo-alert-')));
    const app = join(home, 'apps/tempo');
    mkdirSync(join(app, 'releases/r1/prod'), { recursive: true });
    mkdirSync(join(app, 'releases/r1/deploy/vps'), { recursive: true });
    symlinkSync(join(app, 'releases/r1'), join(app, 'current'));
    mkdirSync(join(app, 'repo-jobs/scripts'), { recursive: true });
    writeFileSync(join(app, 'repo-jobs/scripts/notify-job-failure.ts'), '');
    mkdirSync(join(app, 'shared'));
    writeFileSync(join(app, 'shared/env.prod'), 'TEMPO_ENV=prod\nDATABASE_URL=postgresql://tempo_prod:x$y@127.0.0.1:1/tempo_prod\n');
    // Faux pnpm : échoue comme le vrai si le script est absent du répertoire,
    // et note le répertoire, les arguments et la cible, jamais l'URL.
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pnpm'), '#!/usr/bin/env bash\n[ -f "$3" ] || exit 1\nprintf \'%s|%s|%s|%s\\n\' "$(pwd -P)" "$*" "${TEMPO_ENV:-}" "${DATABASE_URL:+url}" >>"$HOME/pnpm.log"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'timeout'), '#!/usr/bin/env bash\nshift\nexec "$@"\n', { mode: 0o755 });
    const { stderr } = await run('bash', [resolve(process.cwd(), 'deploy/vps/job-alert.sh'), 'tempo-accrual.service'], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
    expect(stderr).not.toContain('notification interne impossible');
    expect(readFileSync(join(home, 'pnpm.log'), 'utf8'))
      .toBe(`${join(app, 'repo-jobs')}|exec tsx scripts/notify-job-failure.ts tempo-accrual.service|prod|url\n`);
  });
  it('refuse une unité étrangère à Tempo sans échouer', async () => {
    const { stderr } = await run('bash', [resolve(process.cwd(), 'deploy/vps/job-alert.sh'), 'autre.service'], { env: { ...process.env, HOME: tmpdir() } });
    expect(stderr).toContain('unité refusée');
  });
});
