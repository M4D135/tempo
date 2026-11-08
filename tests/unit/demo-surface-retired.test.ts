import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('retrait de l’ancienne instance publique de démonstration', () => {
  it('supprime le service, le sélecteur et le support basePath', () => {
    for (const path of [
      'deploy/vps/tempo-demo.service',
      'src/components/env-switcher.tsx',
      'src/lib/base-path.ts',
    ]) {
      expect(existsSync(resolve(root, path)), path).toBe(false);
    }

    const productSource = [
      read('next.config.ts'),
      read('src/components/app-shell.tsx'),
      read('src/app/(public)/login/page.tsx'),
      read('src/app/(public)/demande-compte/page.tsx'),
    ].join('\n');
    for (const token of [
      'NEXT_PUBLIC_TEMPO_ENV',
      'NEXT_PUBLIC_BASE_PATH',
      'TEMPO_BASE_PATH',
      'DEMO_PASSWORD',
    ]) {
      expect(productSource).not.toContain(token);
    }
  });

  it('ne propose plus de démonstration sur la vitrine', () => {
    const landing = read('src/app/(public)/page.tsx');
    expect(landing).not.toContain('href="/demo"');
    expect(landing).not.toContain('Voir la démo');
    expect(landing).not.toContain('Explorer la démo');
    expect(landing).toContain('Voir les écrans');
  });

  it('construit une seule application pour deux processus isolés', () => {
    const install = read('deploy/vps/install.sh');
    const devService = read('deploy/vps/tempo-dev.service');
    expect(install).toContain('ensure_db tempo_prod tempo_prod');
    expect(install).toContain('ensure_db tempo_dev tempo_dev');
    expect(install).toMatch(/TEMPO_ENV=prod[^\n]*pnpm build/);
    expect(install).toContain('wait_for_health tempo-dev.service 3401 dev');
    expect(devService).toContain('Environment=TEMPO_ENV=dev');
    expect(devService).toContain('Environment=PORT=3401');
    expect(install).not.toContain('ensure_db tempo_demo tempo_demo');
    expect(install).not.toContain('NEXT_PUBLIC_TEMPO_ENV=demo');
    expect(install).not.toMatch(/TEMPO_ENV=prod[^\n]*pnpm db:seed/);
    expect(install).toContain('DATABASE_URL="$gate_url" pnpm db:seed');
  });

  it('rend l’ancienne URL inerte et sauvegarde seulement dev/prod', () => {
    const caddy = read('deploy/vps/tempo.estrasse.fr.Caddyfile');
    const backup = read('deploy/vps/backup.sh');
    const demoBlock = caddy.slice(
      caddy.indexOf('handle /demo*'),
      caddy.indexOf('@switchDev'),
    );
    expect(caddy).toContain('handle /demo*');
    expect(demoBlock).toContain('respond 404');
    expect(demoBlock).not.toContain('reverse_proxy');
    expect(caddy).toContain('reverse_proxy 127.0.0.1:3401');
    expect(backup).toContain('dump tempo_prod tempo_prod');
    expect(backup).toContain('dump tempo_dev tempo_dev');
    expect(backup).not.toContain('dump tempo_demo tempo_demo');
  });
});
