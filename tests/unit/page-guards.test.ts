// Constat U3 : une page ne jette jamais pour une session expirée ou un droit
// manquant ; elle redirige. Les gardes qui jettent restent aux actions et API.
import { execFileSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), check: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn((url: string) => { throw new Error(`NEXT_REDIRECT:${url}`); }) }));
vi.mock('@/server/auth', () => ({ requirePageUser: mocks.user }));
vi.mock('@/server/acl/engine', () => ({ checkPermission: mocks.check, checkAnyPermission: mocks.check, getEffectivePermissions: async () => new Set(['user.manage']) }));

import { requirePageAllPermissions, requirePagePermission } from '@/server/page-guards';

describe('gardes des pages', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.user.mockResolvedValue({ id: 'u' }); });

  it('renvoie à l’accueil sans le droit, au lieu de jeter', async () => {
    mocks.check.mockResolvedValue(false);
    await expect(requirePagePermission('team.manage')).rejects.toThrow('NEXT_REDIRECT:/accueil');
    await expect(requirePageAllPermissions(['user.manage', 'role.manage'])).rejects.toThrow('NEXT_REDIRECT:/accueil');
    mocks.check.mockResolvedValue(true);
    await expect(requirePagePermission('team.manage')).resolves.toEqual({ id: 'u' });
  });

  it('aucune page n’emploie une garde qui jette', () => {
    const offenders = execFileSync('bash', ['-c', 'grep -rlE "await (requirePermission|requireAnyPermission|requireAllPermissions|requireUser)\\(" src/app --include=page.tsx || true'], { encoding: 'utf8' }).trim();
    expect(offenders).toBe('');
  });

  it('les écrans d’erreur réessaient réellement et l’application garde sa coquille', async () => {
    const { readFileSync, existsSync } = await import('node:fs');
    expect(readFileSync('src/app/error.tsx', 'utf8')).toMatch(/onClick=\{\(\) => retry\(\)\}/);
    expect(existsSync('src/app/(app)/error.tsx')).toBe(true);
    expect(readFileSync('src/app/(app)/error.tsx', 'utf8')).toMatch(/retry\(\)/);
    for (const file of ['src/app/(app)/profil/delegation-actions.ts', 'src/app/(app)/admin/periode-conges/actions.ts']) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/throw new Error\(/);
    }
  });
});
