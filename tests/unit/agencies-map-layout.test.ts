import { describe, expect, it } from 'vitest';
import {
  layoutMapSites,
  type MapSite,
} from '../../src/app/(app)/agences/agencies-map';

function site(
  id: string,
  latitude: number,
  longitude: number,
): MapSite {
  return {
    id,
    name: `Site ${id}`,
    address: null,
    postalCode: null,
    city: null,
    latitude,
    longitude,
    userCount: 0,
  };
}

describe('plan local des agences', () => {
  it('centre un site unique et accepte les coordonnées nulles géographiquement', () => {
    const { positioned, invalid } = layoutMapSites([site('origine', 0, 0)]);

    expect(invalid).toEqual([]);
    expect(positioned).toHaveLength(1);
    expect(positioned[0]).toMatchObject({ left: 50, top: 50 });
  });

  it('place le nord au-dessus et l’est à droite', () => {
    const { positioned } = layoutMapSites([
      site('sud-ouest', 43.3, -1.5),
      site('nord-est', 50.6, 7.5),
    ]);
    const southWest = positioned.find((point) => point.id === 'sud-ouest')!;
    const northEast = positioned.find((point) => point.id === 'nord-est')!;

    expect(northEast.left).toBeGreaterThan(southWest.left);
    expect(northEast.top).toBeLessThan(southWest.top);
    for (const point of positioned) {
      expect(point.left).toBeGreaterThanOrEqual(8);
      expect(point.left).toBeLessThanOrEqual(92);
      expect(point.top).toBeGreaterThanOrEqual(8);
      expect(point.top).toBeLessThanOrEqual(92);
    }
  });

  it('isole les coordonnées non affichables au lieu de casser toute la carte', () => {
    const { positioned, invalid } = layoutMapSites([
      site('lyon', 45.764, 4.8357),
      site('latitude-invalide', 91, 4),
      site('longitude-invalide', 45, Number.NaN),
    ]);

    expect(positioned.map((point) => point.id)).toEqual(['lyon']);
    expect(invalid.map((point) => point.id)).toEqual([
      'latitude-invalide',
      'longitude-invalide',
    ]);
  });
});
