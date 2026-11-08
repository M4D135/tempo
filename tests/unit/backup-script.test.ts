// Constat X5 : backup.sh réel, faux HOME et faux outils PostgreSQL. Un échec
// ne laisse aucun .partial, la purge précède le dump en gardant les derniers
// jeux vérifiés, l'espace disque est contrôlé, le mot de passe sort de argv.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('sauvegarde locale', () => {
  let home = ''; let backups = ''; let pgbin = ''; let bin = '';
  const run = (extra: Record<string, string> = {}) => spawnSync('bash', [resolve('deploy/vps/backup.sh')], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, TEMPO_PGBIN: pgbin, BACKUP_MIN_FREE_KB: '1', ...extra }, encoding: 'utf8' });
  const exe = (path: string, body: string) => { writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tempo-backup-'));
    const shared = join(home, 'apps/tempo/shared');
    backups = join(shared, 'backups'); pgbin = join(home, 'pgbin'); bin = join(home, 'bin');
    for (const dir of [backups, join(shared, 'postgres'), pgbin, bin, ...['prod', 'dev', 'staging'].map((env) => join(shared, `uploads-${env}`))]) mkdirSync(dir, { recursive: true });
    for (const role of ['tempo_prod', 'tempo_dev', 'tempo_staging']) writeFileSync(join(shared, 'postgres', `${role}.pw`), `mot-de-passe-${role}`);
    exe(join(pgbin, 'pg_dump'), `printf '%s\\n' "$*" >>"$HOME/pg_dump.args"; printf '%s\\n' "$PGPASSWORD" >>"$HOME/pg_dump.env"
while [ $# -gt 0 ]; do [ "$1" = -f ] && out=$2; shift; done
echo dump >"$out"; [ "\${FAIL_DUMP:-0}" = 0 ]`);
    exe(join(pgbin, 'pg_restore'), 'exit 0');
    exe(join(bin, 'flock'), 'exit 0');
    exe(join(bin, 'sha256sum'), 'exec shasum -a 256 "$@"');
    // Cinq anciens dumps PROD vérifiés (40 à 44 jours) et un reste partiel.
    // `find -mtime` lit l'horloge réelle : la référence est l'horodatage que le
    // système de fichiers vient de poser, pas Date.now() (simulable).
    for (let index = 0; index < 5; index++) {
      const file = join(backups, `tempo_prod-2026080${index + 1}T033000.dump`);
      writeFileSync(file, 'ancien'); writeFileSync(`${file}.sha256`, 'x');
      const when = new Date(statSync(file).mtimeMs - (44 - index) * 86_400_000);
      utimesSync(file, when, when);
    }
    writeFileSync(join(backups, 'tempo_prod-20260901T033000.dump.partial'), 'reste');
  });
  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  it('un échec du dump ne laisse aucun partiel et la purge a déjà eu lieu', () => {
    const result = run({ FAIL_DUMP: '1' });
    expect(result.status).not.toBe(0);
    const files = readdirSync(backups);
    expect(files.filter((file) => file.endsWith('.partial'))).toEqual([]);
    expect(files.filter((file) => /^tempo_prod-2026080\d.*\.dump$/.test(file)).sort()).toEqual(['tempo_prod-20260803T033000.dump', 'tempo_prod-20260804T033000.dump', 'tempo_prod-20260805T033000.dump']);
  });

  it('passe le mot de passe par l’environnement, jamais dans la ligne de commande', () => {
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const args = readFileSync(join(home, 'pg_dump.args'), 'utf8');
    expect(args).not.toContain('mot-de-passe');
    expect(args).toContain('-U tempo_prod -d tempo_prod');
    expect(readFileSync(join(home, 'pg_dump.env'), 'utf8').trim().split('\n')).toEqual(['mot-de-passe-tempo_prod', 'mot-de-passe-tempo_dev', 'mot-de-passe-tempo_staging']);
    expect(readdirSync(backups).filter((file) => file.endsWith('.partial'))).toEqual([]);
  });

  // Relecture croisée de la vague 3 : refresh-dev-from-prod.sh laisse un dump
  // PROD complet et une archive des uploads DEV (avatars) ; les deux expirent
  // à 30 jours, comme les sauvegardes, avec leur somme de contrôle.
  it('purge à 30 jours les copies faites avant un rafraîchissement DEV', () => {
    const refresh = readFileSync('deploy/vps/refresh-dev-from-prod.sh', 'utf8');
    const named = (variable: string) => new RegExp(`^readonly ${variable}="\\$BACKUP_DIR/(.+)\\$STAMP(\\.[a-z.]+)"$`, 'm').exec(refresh);
    const snapshots = [named('PROD_SNAPSHOT'), named('DEV_UPLOADS_BACKUP')].map((match) => {
      expect(match).not.toBeNull();
      return (stamp: string) => `${match![1]}${stamp}${match![2]}`;
    });
    const age = (file: string, days: number) => {
      const when = new Date(statSync(file).mtimeMs - days * 86_400_000);
      utimesSync(file, when, when);
    };
    const expected: string[] = [];
    for (const name of snapshots) {
      for (const [stamp, days] of [['20260801T120000', 40], ['20260920T120000', 5]] as const) {
        const file = join(backups, name(stamp));
        writeFileSync(file, 'copie'); writeFileSync(`${file}.sha256`, 'x');
        age(file, days); age(`${file}.sha256`, days);
        if (days < 30) expected.push(name(stamp), `${name(stamp)}.sha256`);
      }
    }
    expect(snapshots.map((name) => name('S'))).toEqual(['tempo_prod-before-dev-refresh-S.dump', 'uploads-dev-before-refresh-S.tar.gz']);
    const result = run({ FAIL_DUMP: '1' });
    expect(result.status).not.toBe(0);
    expect(readdirSync(backups).filter((file) => file.includes('before-')).sort()).toEqual(expected.sort());
  });

  it('refuse de commencer quand le disque manque de place', () => {
    const result = run({ BACKUP_MIN_FREE_KB: '999999999999' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('espace disque insuffisant');
    expect(existsSync(join(home, 'pg_dump.args'))).toBe(false);
  });
});
