import { describe, expect, it } from 'vitest';
import { FAMILY_LEAVE_CATALOG, FAMILY_LEAVE_SOURCES, FAMILY_LEAVE_VERIFIED_ON } from '@/server/domain/family-leave-catalog';

// Valeurs relues sur les sources officielles le 03/10/2026 : toute
// modification doit refaire cette vérification et mettre à jour la date.
describe('catalogue légal des congés familiaux', () => {
  it('fige les durées minimales vérifiées', () => {
    expect(Object.fromEntries(FAMILY_LEAVE_CATALOG.map((entry) => [entry.code, entry.maxDays]))).toEqual({
      'FAM-MAR': 4, 'FAM-ENF-MAR': 1, 'FAM-NAISS': 3, 'FAM-DEUIL-ENF': 14, 'FAM-DEUIL-CONGE': 8,
      'FAM-DEUIL-CONJ': 3, 'FAM-DEUIL-PAR': 3, 'FAM-DEUIL-BPAR': 3, 'FAM-DEUIL-FRAT': 3, 'FAM-HAND': 10,
    });
  });
  it('trace la date de vérification et les sources officielles', () => {
    expect(FAMILY_LEAVE_VERIFIED_ON).toBe('2026-10-03');
    expect(FAMILY_LEAVE_SOURCES).toEqual(expect.arrayContaining([
      'https://code.travail.gouv.fr/code-du-travail/l3142-4', 'https://code.travail.gouv.fr/code-du-travail/l3142-1-1',
    ]));
  });
  it('dit le cas à 12 ou 14 jours dans la description du décès d’un enfant', () => {
    expect(FAMILY_LEAVE_CATALOG.find((entry) => entry.code === 'FAM-DEUIL-ENF')?.description).toMatch(/12 jours, 14 jours lorsque l’enfant a moins de 25 ans/);
  });
});
