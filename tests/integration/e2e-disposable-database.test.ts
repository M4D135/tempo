// Intégration SQL réelle : création d'une base jetable unique, refus de la
// réutiliser, suppression idempotente. Ignoré sans DATABASE_URL loopback *_test.
//
// La création et la suppression de bases relèvent du rôle opérateur de test, pas
// du rôle applicatif : sur le VPS, `tempo_dev` n'a ni CREATEDB ni SUPERUSER et ne
// doit jamais les recevoir. L'installateur fournit donc explicitement
// TEMPO_RESET_TEST_OPERATOR_URL au seul processus de tests ; quand il est présent,
// c'est lui qui ouvre et ferme la base jetable. Le helper conserve toutes ses
// gardes (loopback, suffixe _test, identifiant ≤ 63 octets) sur cette cible, et la
// base créée reste jointe par le rôle applicatif.
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createDisposableDatabase, dropDisposableDatabase } from '../e2e/disposable-database';

const base = process.env.DATABASE_URL;
const operator = process.env.TEMPO_RESET_TEST_OPERATOR_URL;
const enabled = Boolean(base) && new URL(base!).pathname.endsWith('_test');

// Rôle opérateur explicite quand il est fourni, sinon cible de référence.
const provisioningUrl = operator ?? base!;

const stem = base ? new URL(base).pathname.slice(1, -'_test'.length) : '';
const databaseName = `${stem}_it${randomBytes(4).toString('hex')}_test`;

describe.skipIf(!enabled)('base jetable E2E (PostgreSQL réel)', () => {
  afterAll(async () => {
    if (enabled) await dropDisposableDatabase(provisioningUrl, databaseName).catch(() => undefined);
  });

  it('crée une base neuve, signale une réutilisation, puis supprime sans bruit', async () => {
    expect(Buffer.byteLength(databaseName)).toBeLessThanOrEqual(63);
    expect(await createDisposableDatabase(provisioningUrl, databaseName)).toBe('created');
    expect(await createDisposableDatabase(provisioningUrl, databaseName)).toBe('existing');
    await dropDisposableDatabase(provisioningUrl, databaseName);
    await dropDisposableDatabase(provisioningUrl, databaseName);
  });

  it('refuse une cible non jetable avant toute connexion', async () => {
    const notDisposable = new URL(base!);
    notDisposable.pathname = '/tempo';
    await expect(createDisposableDatabase(notDisposable.toString(), 'tempo'))
      .rejects.toThrow(/refusée/);
  });

  // Le rôle opérateur n'ouvre aucune porte : les gardes s'appliquent à lui aussi.
  it('refuse une cible opérateur qui ne désigne pas une base jetable loopback', async () => {
    const escaped = new URL(provisioningUrl);
    escaped.pathname = '/tempo_prod';
    const escapedUrl = escaped.toString();
    await expect(createDisposableDatabase(escapedUrl, databaseName)).rejects.toThrow(/refusée/);
    await expect(dropDisposableDatabase(escapedUrl, databaseName)).rejects.toThrow(/refusée/);
  });
});
