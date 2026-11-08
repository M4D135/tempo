// Preuve ciblée des gardes de provisionnement du sandbox d'identité : qui a le
// droit de créer la base fille, et contre quelles cibles on refuse. Aucun mock :
// resolveFixtureAdminUrl est la fonction réellement appelée par
// createDisposableStore, et les appels de createDisposableStore ci-dessous
// échouent AVANT toute ouverture de socket (port 54399 non écouté).
import { afterEach, describe, expect, it } from 'vitest';
import { createDisposableStore, resolveFixtureAdminUrl } from '../helpers/identity-sandbox';

const RUNTIME = 'postgresql://tempo_dev:runtime-pw@127.0.0.1:54399/tempo_gate_20261024013241_4242_test';
const OPERATOR = 'postgresql://tempo_su:operator-pw@127.0.0.1:54399/tempo_gate_20261024013241_4242_test';

const savedOperatorUrl = process.env.TEMPO_RESET_TEST_OPERATOR_URL;
afterEach(() => {
  if (savedOperatorUrl === undefined) delete process.env.TEMPO_RESET_TEST_OPERATOR_URL;
  else process.env.TEMPO_RESET_TEST_OPERATOR_URL = savedOperatorUrl;
});

describe('sandbox d’identité : rôle opérateur de provisionnement', () => {
  it('accepte un opérateur explicite du même cluster loopback', () => {
    const admin = resolveFixtureAdminUrl(OPERATOR, RUNTIME);
    expect(admin.username).toBe('tempo_su');
    expect(admin.hostname).toBe('127.0.0.1');
    expect(admin.port).toBe('54399');
  });

  it('refuse un opérateur hors boucle locale', () => {
    expect(() => resolveFixtureAdminUrl(OPERATOR.replace('127.0.0.1', 'db.interne.example'), RUNTIME))
      .toThrow(/boucle locale/);
    expect(() => resolveFixtureAdminUrl(OPERATOR.replace('127.0.0.1', '10.0.0.8'), RUNTIME))
      .toThrow(/boucle locale/);
  });

  it('accepte l’IPv6 boucle locale', () => {
    const admin = resolveFixtureAdminUrl(OPERATOR.replace('127.0.0.1', '[::1]'), RUNTIME.replace('127.0.0.1', '[::1]'));
    expect(admin.hostname).toBe('[::1]');
  });

  it('refuse une cible servie ou non jetable', () => {
    for (const served of ['/tempo_prod', '/tempo', '/tempo_staging', '/postgres', '/tempo_gate_test2']) {
      expect(() => resolveFixtureAdminUrl(OPERATOR.replace(/\/[^/]*$/, served), RUNTIME), served)
        .toThrow(/base de test/);
    }
  });

  it('refuse un autre cluster que celui de la base runtime', () => {
    expect(() => resolveFixtureAdminUrl(OPERATOR.replace('54399', '54330'), RUNTIME))
      .toThrow(/même cluster/);
    // Le port implicite est comparé, pas ignoré.
    expect(() => resolveFixtureAdminUrl(OPERATOR.replace(':54399', ''), RUNTIME))
      .toThrow(/même cluster/);
  });

  it('refuse une URL qui n’est pas PostgreSQL, sans rôle ou illisible', () => {
    expect(() => resolveFixtureAdminUrl(OPERATOR.replace('postgresql://', 'http://'), RUNTIME))
      .toThrow(/PostgreSQL attendu/);
    expect(() => resolveFixtureAdminUrl('postgresql://127.0.0.1:54399/tempo_gate_20261024013241_4242_test', RUNTIME))
      .toThrow(/rôle opérateur absent/);
    expect(() => resolveFixtureAdminUrl('pas-une-url', RUNTIME)).toThrow(/URL invalide/);
  });

  it('refuse explicitement une fixture non autorisée au lieu de la masquer par null', async () => {
    // Base hors loopback : refus immédiat.
    await expect(createDisposableStore(RUNTIME.replace('127.0.0.1', 'db.interne.example'), 'tempo_probe'))
      .rejects.toThrow(/boucle locale/);
    // Base non jetable : refus immédiat.
    await expect(createDisposableStore(RUNTIME.replace(/_test$/, '_prod'), 'tempo_probe'))
      .rejects.toThrow(/base de test/);
    // Nom de base source inattendu (T majuscule d’horodatage ISO).
    await expect(createDisposableStore(RUNTIME.replace('20261024013241', '20261024T013241'), 'tempo_probe'))
      .rejects.toThrow(/nom de base de test inattendu/);
    // Opérateur explicite hors périmètre : échec clair, jamais un null toléré.
    await expect(createDisposableStore(RUNTIME, 'tempo_probe', OPERATOR.replace('127.0.0.1', 'db.interne.example')))
      .rejects.toThrow(/boucle locale/);
    await expect(createDisposableStore(RUNTIME, 'tempo_probe', OPERATOR.replace(/\/[^/]*$/, '/tempo_prod')))
      .rejects.toThrow(/base de test/);
  });

  it('lit l’opérateur fourni par l’environnement du seul processus de tests', async () => {
    process.env.TEMPO_RESET_TEST_OPERATOR_URL = OPERATOR.replace('127.0.0.1', 'db.interne.example');
    await expect(createDisposableStore(RUNTIME, 'tempo_probe')).rejects.toThrow(/boucle locale/);
    process.env.TEMPO_RESET_TEST_OPERATOR_URL = 'invalide';
    await expect(createDisposableStore(RUNTIME, 'tempo_probe')).rejects.toThrow(/URL invalide/);
  });
});
