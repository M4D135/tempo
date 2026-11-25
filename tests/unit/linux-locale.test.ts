// La langue du serveur ne doit rien changer aux outils du pack Linux.
//
// Constaté le 25 novembre 2026 sur un Ubuntu Server installé depuis l'ISO, en
// français : sous fr_FR.UTF-8, grep fait entrer « É » dans la plage [A-Z]. Le
// contrôle des gabarits prenait le commentaire « Les jetons __DOUBLE_SOULIGNÉ__
// sont remplacés… » pour un jeton oublié, et l'installation s'arrêtait. Les
// machines d'essai précédentes étaient toutes en C.UTF-8. Les outils imposent
// désormais cette locale eux-mêmes.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LINUX = path.resolve(__dirname, '../../deploy/linux');
const COMMON = path.join(LINUX, 'lib/common.sh');
const RENDER = path.join(LINUX, 'lib/render.sh');
const LAUNCHER = path.join(LINUX, 'launcher/tempo-offline-installer.sh.in');
const FRENCH = { LANG: 'fr_FR.UTF-8', LC_ALL: 'fr_FR.UTF-8', LANGUAGE: 'fr_FR:fr' };
// Debian et Ubuntu fournissent toujours C.UTF-8 ; un poste de développement, pas forcément.
const NEUTRAL_AVAILABLE = spawnSync('/bin/bash', ['-c', 'LC_ALL=C.UTF-8 locale charmap 2>/dev/null'], { encoding: 'utf8' }).stdout.trim() === 'UTF-8';

function shell(script: string, ...args: string[]) {
  return spawnSync('/bin/bash', ['-c', script, 'bash', ...args], { encoding: 'utf8', env: { ...process.env, ...FRENCH } });
}

describe('outils du pack Linux : indépendants de la langue du serveur', () => {
  it.skipIf(!NEUTRAL_AVAILABLE)('imposent C.UTF-8 à un appelant en français, et retirent LANGUAGE', () => {
    const result = shell(`source '${COMMON}'; printf '%s|%s' "$LC_ALL" "\${LANGUAGE-absent}"`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('C.UTF-8|absent');
    // Les commandes lancées ensuite héritent de cette locale.
    const child = shell(`source '${COMMON}'; /bin/bash -c 'printf %s "$LC_ALL"'`);
    expect(child.stdout).toBe('C.UTF-8');
  });

  it('ne prennent pas le commentaire accentué du gabarit pour un jeton non résolu', () => {
    const template = readFileSync(path.join(LINUX, 'templates/env.app.example'), 'utf8');
    const comment = template.split('\n').find((line) => line.includes('__DOUBLE_SOULIGNÉ__'));
    // Le commentaire existe toujours : c'est lui qui déclenchait le faux refus.
    expect(comment).toBeDefined();
    const result = shell(`source '${COMMON}'; source '${RENDER}'; assert_no_placeholder prod "$1"`, `${comment}\nAPP_URL=https://192.168.1.50\n`);
    expect(result.status, result.stderr).toBe(0);
    // Là où fr_FR.UTF-8 n'existe pas, bash le signale lui-même au démarrage : ce n'est pas le pack.
    expect(result.stderr.replace(/^.*setlocale.*\n/gm, '')).toBe('');
  });

  it('refusent toujours un vrai jeton oublié', () => {
    const result = shell(`source '${COMMON}'; source '${RENDER}'; assert_no_placeholder prod "$1"`, 'APP_URL=__APP_URL__\nSESSION_SECRET=__SESSION_SECRET__\n');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('gabarit prod : jetons non résolus (__APP_URL__ __SESSION_SECRET__ )');
  });

  it('posent la locale avant toute autre instruction de la bibliothèque commune', () => {
    const common = readFileSync(COMMON, 'utf8');
    const locale = common.indexOf('export LC_ALL=C.UTF-8');
    expect(locale).toBeGreaterThan(-1);
    expect(common.indexOf('TEMPO_PACK_DIR=')).toBeGreaterThan(locale);
    // Rien n'est exécuté avant, hormis le mode strict du shell.
    const before = common.slice(0, common.indexOf('if [[ "$(LC_ALL=C.UTF-8 locale charmap')).split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
    expect(before).toEqual(['set -Eeuo pipefail']);
  });

  it('le fichier d’installation impose la même locale avant d’appeler le moindre outil', () => {
    const launcher = readFileSync(LAUNCHER, 'utf8');
    const locale = launcher.indexOf('export LC_ALL=C.UTF-8');
    expect(locale).toBeGreaterThan(-1);
    for (const later of ['sha256sum', 'tar -tf', 'exec sudo', 'setsid --wait']) {
      expect(launcher.indexOf(later), later).toBeGreaterThan(locale);
    }
  });
});
