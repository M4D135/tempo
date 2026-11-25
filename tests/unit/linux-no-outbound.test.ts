// Tempo ne tente aucune sortie vers Internet depuis ses conteneurs.
//
// Mesuré le 25 novembre 2026 sur un serveur à adresse fixe dont la passerelle
// avale les paquets, en écoutant cette passerelle : pendant l'installation, la
// seule sortie tentée par Tempo était la résolution de « checkpoint.prisma.io »,
// la vérification de version du CLI Prisma, à chaque « migrate deploy » (4 s
// d'attente par base). En usage — 60 pages, 2 898 requêtes — aucune.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DOCKERFILE = readFileSync(path.resolve(__dirname, '../../deploy/linux/Dockerfile'), 'utf8');

// Variables d'environnement d'une étape du Dockerfile, déclarées par ses blocs ENV.
function stageEnvironment(stage: string): Record<string, string> {
  const start = DOCKERFILE.indexOf(` AS ${stage}\n`);
  expect(start, stage).toBeGreaterThan(-1);
  const next = DOCKERFILE.indexOf('\nFROM ', start);
  const body = DOCKERFILE.slice(start, next === -1 ? undefined : next).replace(/\\\n/g, ' ');
  const env: Record<string, string> = {};
  for (const line of body.split('\n')) {
    if (!line.startsWith('ENV ')) continue;
    for (const pair of line.slice(4).trim().split(/\s+/)) {
      const [key, ...value] = pair.split('=');
      if (key) env[key] = value.join('=');
    }
  }
  return env;
}

describe('image Tempo : aucune sortie vers Internet', () => {
  it('coupe la télémétrie de Next et la vérification de version de Prisma à l’exécution', () => {
    const runner = stageEnvironment('runner');
    expect(runner.NEXT_TELEMETRY_DISABLED).toBe('1');
    expect(runner.CHECKPOINT_DISABLE).toBe('1');
  });

  it('les coupe aussi pendant la construction', () => {
    const build = stageEnvironment('build');
    expect(build.NEXT_TELEMETRY_DISABLED).toBe('1');
    expect(build.CHECKPOINT_DISABLE).toBe('1');
  });

  it('les migrations passent bien par le CLI que cette variable fait taire', () => {
    for (const script of ['install-tempo.sh', 'tempo-update.sh']) {
      const content = readFileSync(path.resolve(__dirname, '../../deploy/linux/bin', script), 'utf8');
      expect(content, script).toContain('pnpm exec prisma migrate deploy');
    }
  });
});
