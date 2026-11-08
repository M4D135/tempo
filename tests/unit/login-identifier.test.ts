// Identifiant de connexion : courriel ou jeton d'identifiant sûr (compte admin
// local de développement). Aucun espace, aucune énumération de comptes.
import { describe, expect, it } from 'vitest';
import { isAcceptableLogin, isEmailLike, isLoginHandle, normalizeLogin } from '@/server/domain/login-identifier';

describe('identifiant de connexion', () => {
  it('accepte les courriels usuels', () => {
    for (const value of ['jean.dupont@corp.fr', 'a@b.co', 'prenom.nom+tempo@sub.domain.fr']) {
      expect(isEmailLike(value), value).toBe(true);
      expect(isAcceptableLogin(value), value).toBe(true);
    }
  });

  it('accepte un jeton d’identifiant (admin local)', () => {
    for (const value of ['admin', 'admin-dev', 'admin_dev', 'admin2', 'a1']) {
      expect(isLoginHandle(value), value).toBe(true);
      expect(isAcceptableLogin(value), value).toBe(true);
    }
  });

  it('refuse les entrées qui ne sont ni un courriel ni un jeton sûr', () => {
    for (const value of [
      '', '   ', 'admin ', 'ad min', 'root/x', 'a'.repeat(300),
      '-admin', 'admin-', '.admin', 'admin.', 'ADMIN@', 'jean@', '@corp.fr',
      'jean dupont@corp.fr', 'jean@corp', 'jean\n@corp.fr', 'a'.repeat(400), 'admin'.repeat(20),
    ]) {
      expect(isAcceptableLogin(value), JSON.stringify(value)).toBe(false);
    }
  });

  it('un jeton ne peut pas contenir d’arobase : pas de contournement de la validation', () => {
    expect(isLoginHandle('jean@corp.fr')).toBe(false);
    expect(isLoginHandle('admin@tempo.local')).toBe(false);
  });

  it('normalise avant toute recherche en base', () => {
    expect(normalizeLogin('  Admin@Tempo.Local ')).toBe('admin@tempo.local');
    expect(normalizeLogin('  ADMIN ')).toBe('admin');
    expect(normalizeLogin('\tJean.Dupont@Corp.FR\n')).toBe('jean.dupont@corp.fr');
  });

  it('la normalisation rend la recherche insensible à la casse sans créer d’ambiguïté', () => {
    expect(normalizeLogin(normalizeLogin('Admin'))).toBe('admin');
    expect(isAcceptableLogin(normalizeLogin(' Admin '))).toBe(true);
  });
});
