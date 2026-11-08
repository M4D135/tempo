import { describe, expect, it } from 'vitest';
import { personDisplayName } from '@/server/domain/person-name';

describe('nom affiché', () => {
  it('accepte un nom de famille vide sans espace parasite', () => {
    expect(personDisplayName('Marion', '')).toBe('Marion');
    expect(personDisplayName('  Marion  ', '   ')).toBe('Marion');
  });

  it('assemble prénom et nom lorsqu’ils sont renseignés', () => {
    expect(personDisplayName('Stéphane', 'Martin')).toBe('Stéphane Martin');
  });
});
