import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('retrait des surfaces d’essai et commerciales', () => {
  it('supprime les routes, composants et services dédiés', () => {
    for (const path of [
      'src/app/(public)/essai/page.tsx',
      'src/app/(app)/admin/essais/page.tsx',
      'src/app/(app)/admin/clients/page.tsx',
      'src/components/trial-banner.tsx',
      'src/components/commercial-access-gate.tsx',
      'src/server/domain/commercial-access.ts',
      'src/server/domain/trial-request.ts',
      'src/server/services/commercial-access.ts',
      'src/server/services/commercial-organizations.ts',
      'src/server/services/tenant-provisioning.ts',
      'src/server/services/trial-requests.ts',
    ]) {
      expect(existsSync(resolve(root, path)), path).toBe(false);
    }
  });

  it('ne présente plus d’essai sur la vitrine ni dans l’administration', () => {
    const landing = read('src/app/(public)/page.tsx');
    const admin = read('src/app/(app)/admin/page.tsx');
    expect(landing).not.toContain('/essai');
    expect(landing).not.toMatch(/essai 7 jours/i);
    expect(admin).not.toContain('/admin/essais');
    expect(admin).not.toContain('/admin/clients');
  });

  it('retire les gardes et permissions commerciales du produit', () => {
    const runtime = [
      read('src/server/auth.ts'),
      read('src/app/(app)/layout.tsx'),
      read('src/server/acl/permissions.ts'),
    ].join('\n');
    expect(runtime).not.toContain('hasCommercialProductAccess');
    expect(runtime).not.toContain('CommercialAccessGate');
    expect(runtime).not.toContain('TrialBanner');
    expect(runtime).not.toContain('trial.manage');
    expect(runtime).not.toContain('client.manage');
  });
});
