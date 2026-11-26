import { describe, expect, it, vi } from 'vitest';
import type { Permission } from '@/server/acl/permissions';
import { visibleAdminSurfaces } from '@/components/admin-surfaces';

const navigation = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: navigation.redirect }));
import LegacyExcelComparisonPage from '@/app/(app)/rapprochement-excel/page';

const links = (permissions: Permission[]) => visibleAdminSurfaces(new Set(permissions));

describe('outils de reprise dans l’administration', () => {
  it('range le vrai import de comptes dans Données avec sa double permission', () => {
    const surface = links(['user.manage', 'role.manage']).find((item) => item.href === '/admin/import-utilisateurs');
    expect(surface).toMatchObject({ group: 'Données', label: 'Import utilisateurs (Excel)' });
    expect(links(['user.manage']).some((item) => item.href === '/admin/import-utilisateurs')).toBe(false);
    expect(links(['role.manage']).some((item) => item.href === '/admin/import-utilisateurs')).toBe(false);
  });

  it.each(['calendar.view.team', 'calendar.view.all'] as const)('propose une vérification administrative avec export.all + %s', (calendar) => {
    expect(links(['export.all', calendar]).find((item) => item.href === '/admin/rapprochement-excel')).toMatchObject({
      group: 'Données', label: 'Vérifier un ancien planning Excel', desc: 'Comparaison ponctuelle, sans import de congés ni de soldes',
    });
  });

  it.each([[], ['calendar.view.team'], ['calendar.view.all'], ['export.all']] satisfies Permission[][])('masque la comparaison si les droits sont insuffisants : %j', (...permissions) => {
    expect(links(permissions).some((item) => item.href === '/admin/rapprochement-excel')).toBe(false);
  });

  it('conserve les anciens favoris via la route administrative protégée', () => {
    LegacyExcelComparisonPage();
    expect(navigation.redirect).toHaveBeenCalledWith('/admin/rapprochement-excel');
  });
});
