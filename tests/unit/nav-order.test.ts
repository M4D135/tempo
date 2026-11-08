import { describe, expect, it } from 'vitest';
import {
  isSafeInternalPath,
  NAV_ITEM_IDS,
  orderNavItems,
  parseCustomShortcuts,
  parseNavOrder,
  serializeCustomShortcuts,
  serializeNavOrder,
  shortcutPresetGroups,
  type NavItemId,
} from '@/lib/nav-order';

const base = NAV_ITEM_IDS.map((id) => ({ id, label: id }));

describe('ordre personnel de la colonne de navigation', () => {
  it('analyse un CSV connu en ignorant inconnus et doublons', () => {
    expect(parseNavOrder('calendrier,accueil,calendrier,pirate,,inconnu'))
      .toEqual(['calendrier', 'accueil']);
    expect(parseNavOrder(null)).toBeNull();
    expect(parseNavOrder('')).toBeNull();
    expect(parseNavOrder(',,,nimporte')).toBeNull();
  });

  it('réordonne selon la préférence et garde les absents en fin d’ordre stable', () => {
    const ordered = orderNavItems(base, ['messagerie', 'accueil']);
    expect(ordered.map((item) => item.id)[0]).toBe('messagerie');
    expect(ordered.map((item) => item.id)[1]).toBe('accueil');
    // Les items absents de la préférence suivent l’ordre par défaut.
    expect(ordered.map((item) => item.id).slice(2)).toEqual(
      NAV_ITEM_IDS.filter((id) => id !== 'messagerie' && id !== 'accueil'),
    );
  });

  it('ignore l’ancien raccourci Excel dans les préférences enregistrées', () => {
    expect(NAV_ITEM_IDS).not.toContain('rapprochement-excel');
    expect(parseNavOrder('rapprochement-excel,accueil,admin')).toEqual(['accueil', 'admin']);
  });

  it('sans préférence, l’ordre produit est la copie exacte du défaut', () => {
    expect(orderNavItems(base, null).map((item) => item.id)).toEqual([...NAV_ITEM_IDS]);
  });

  it('sérialise et reboucle sans perte ni injection possible', () => {
    const order: NavItemId[] = ['audit', 'admin', 'accueil'];
    const round = parseNavOrder(serializeNavOrder(order));
    expect(round).toEqual(order);
    expect(serializeNavOrder(['accueil' as NavItemId, 'pirate' as NavItemId]))
      .toBe('accueil');
  });
});

describe('raccourcis personnels guidés', () => {
  it('réserve le raccourci suivi d’équipe à la capacité de gestion du pointage', () => {
    const capabilities = { canCreate: false, canPilot: true, canManageTeams: false, canViewTeamProjection: false,
      canValidate: false, canRecordTeam: false, canAdmin: false, canAudit: false, messagingEnabled: false };
    expect(shortcutPresetGroups(capabilities).flatMap((group) => group.shortcuts).map((item) => item.url)).not.toContain('/equipe-maintenant');
    expect(shortcutPresetGroups({ ...capabilities, canManageAttendance: true }).flatMap((group) => group.shortcuts)).toContainEqual({ label: 'Suivi d’équipe', url: '/equipe-maintenant' });
  });
  it('propose uniquement les groupes permis et leurs vues utiles', () => {
    const employeeGroups = shortcutPresetGroups({
      canCreate: true,
      canPilot: false,
      canManageTeams: false,
      canViewTeamProjection: false,
      canValidate: false,
      canRecordTeam: false,
      canAdmin: false,
      canAudit: false,
      messagingEnabled: true,
    });
    expect(employeeGroups.map((group) => group.label)).toEqual(['Mon espace']);
    expect(employeeGroups[0]?.shortcuts).toContainEqual({
      label: 'Poser un congé',
      url: '/poser',
    });
    expect(employeeGroups[0]?.shortcuts).toContainEqual({
      label: 'Messagerie',
      url: '/messagerie',
    });

    const managerGroups = shortcutPresetGroups({
      canCreate: true,
      canPilot: true,
      canManageTeams: true,
      canViewTeamProjection: true,
      canValidate: true,
      canRecordTeam: true,
      canAdmin: true,
      canAudit: true,
      messagingEnabled: false,
    });
    expect(managerGroups.map((group) => group.label)).toEqual([
      'Mon espace',
      'Management',
      'Administration',
    ]);
    expect(managerGroups.flatMap((group) => group.shortcuts)).toContainEqual({
      label: 'Absences à venir',
      url: '/pilotage?vue=absences',
    });
  });

  it('ne propose les raccourcis sensibles qu’avec leur permission exacte', () => {
    const shortcuts = shortcutPresetGroups({
      canCreate: false,
      canPilot: true,
      canManageTeams: false,
      canViewTeamProjection: false,
      canValidate: false,
      canRecordTeam: false,
      canAdmin: false,
      canAudit: false,
      messagingEnabled: false,
    }).flatMap((group) => group.shortcuts);

    expect(shortcuts).toContainEqual({ label: 'Pilotage', url: '/pilotage' });
    expect(shortcuts).not.toContainEqual({ label: 'Mes équipes', url: '/mes-equipes' });
    expect(shortcuts).not.toContainEqual({ label: 'Projection de l’équipe', url: '/projection-equipe' });
  });

  it('conserve les liens internes et rejette les sorties de Tempo', () => {
    expect(isSafeInternalPath('/pilotage?vue=absences')).toBe(true);
    expect(isSafeInternalPath('https://example.com')).toBe(false);
    expect(isSafeInternalPath('//example.com')).toBe(false);
    expect(isSafeInternalPath('/\\example.com')).toBe(false);
    expect(isSafeInternalPath('/pilotage\n/autre')).toBe(false);

    const stored = serializeCustomShortcuts([
      { label: 'Absences; équipe', url: '/pilotage?vue=absences' },
      { label: 'Externe', url: 'https://example.com' },
    ]);
    expect(parseCustomShortcuts(stored)).toEqual([
      { label: 'Absences  équipe', url: '/pilotage?vue=absences' },
    ]);
  });

  it('sérialise sans perte trois raccourcis à leur longueur maximale', () => {
    const shortcuts = Array.from({ length: 3 }, (_, index) => ({
      label: `${index}`.repeat(30),
      url: `/${index}${'a'.repeat(118)}`,
    }));
    const stored = serializeCustomShortcuts(shortcuts);
    expect(stored.length).toBeGreaterThan(400);
    expect(stored.length).toBeLessThanOrEqual(512);
    expect(parseCustomShortcuts(stored)).toEqual(shortcuts);
  });
});
