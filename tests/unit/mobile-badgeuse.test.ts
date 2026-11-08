// Lot 18 (rapport F, « Faits demandés » : la Badgeuse n'est que derrière
// « Plus » dans la barre mobile) : la règle d'éligibilité et la répartition
// des entrées de la barre mobile.
import { describe, expect, it } from 'vitest';
import { teamOffersWebClock } from '@/server/domain/attendance-features';
import { mobileNavigation } from '@/lib/mobile-nav';
import { NAV_ITEM_IDS, type NavItemId } from '@/lib/nav-order';

describe('équipe proposant la badgeuse web', () => {
  const features = { attendance: true, attendance_web: true };
  const policy = { attendanceEnabled: true, webClockEnabled: true };

  it('exige les deux modules et une règle datée qui autorise le pointage web', () => {
    expect(teamOffersWebClock({ features, policy })).toBe(true);
    expect(teamOffersWebClock({ features: { ...features, attendance: false }, policy })).toBe(false);
    expect(teamOffersWebClock({ features: { ...features, attendance_web: false }, policy })).toBe(false);
    expect(teamOffersWebClock({ features, policy: { ...policy, webClockEnabled: false } })).toBe(false);
    expect(teamOffersWebClock({ features, policy: { ...policy, attendanceEnabled: false } })).toBe(false);
  });

  it('refuse par défaut quand la règle ou l’état des modules manque', () => {
    expect(teamOffersWebClock({ features, policy: null })).toBe(false);
    expect(teamOffersWebClock({ features: undefined, policy })).toBe(false);
    expect(teamOffersWebClock({ features: {}, policy })).toBe(false);
  });
});

describe('barre de navigation mobile', () => {
  const all: readonly NavItemId[] = NAV_ITEM_IDS;
  const withoutClock = all.filter((id) => id !== 'pointage');

  it('met la badgeuse à la place du calendrier pour une personne éligible, sans dépasser cinq entrées', () => {
    const layout = mobileNavigation({ webClock: true, visibleIds: all });
    expect(layout.fourthSlot).toBe('pointage');
    expect(layout.moreIds).toContain('calendrier');
    expect(layout.moreIds).not.toContain('pointage');
  });

  it('laisse la barre inchangée pour une personne non éligible', () => {
    const layout = mobileNavigation({ webClock: false, visibleIds: all });
    expect(layout.fourthSlot).toBe('calendrier');
    expect(layout.moreIds).toContain('pointage');
    expect(layout.moreIds).not.toContain('calendrier');
  });

  it('ouvre la badgeuse sur l’équipe désignée quand ce n’est pas l’équipe par défaut (relecture)', () => {
    expect(mobileNavigation({ webClock: true, visibleIds: all }).clockHref).toBe('/pointage');
    expect(mobileNavigation({ webClock: true, webClockTeamId: null, visibleIds: all }).clockHref).toBe('/pointage');
    expect(mobileNavigation({ webClock: true, webClockTeamId: 'équipe a/b', visibleIds: all }).clockHref)
      .toBe('/pointage?teamId=%C3%A9quipe%20a%2Fb');
  });

  it('ne place pas la badgeuse quand son module est masqué pour la personne', () => {
    const layout = mobileNavigation({ webClock: true, visibleIds: withoutClock });
    expect(layout.fourthSlot).toBe('calendrier');
    expect(layout.moreIds).not.toContain('calendrier');
  });
});
