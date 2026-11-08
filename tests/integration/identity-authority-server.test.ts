// Serveur interne de l'autorité : gardes d'accès, de débit et de taille.
//
// Le manipulateur d'opérations RÉEL est appelé avec un magasin PostgreSQL séparé
// (seconde base « _test ») et la configuration de jetons de l'hôte injectée.
// Aucune garde n'est simulée : ce fichier prouve que le jeton de lecture ne peut
// pas muter, qu'une panne de configuration n'est jamais un refus d'identifiants,
// et qu'un reset ne réactive pas un sujet désactivé.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import type { PrismaClient } from '@/generated/prisma/client';
import { hashPassword } from '@/server/auth-password';
import { handleIdentityOperation, resetIdentityRateLimits, identityRateLimitEntries, constantTimeEquals } from '@/server/identity/authority-server';
import type { StoreClient } from '@/server/identity/store';
import {
  createDisposableStore,
  NO_CREATEDB,
  type DisposableStore,
} from '../helpers/identity-sandbox';

const base = process.env.DATABASE_URL;
const RUN = `srv${Date.now()}`;
const PW = 'Passer!Word1-2026';
const READ = 'jeton-lecture';
const WRITE = 'jeton-hote';

function call(op: string, body: unknown, token: string, ip = '203.0.113.7', headers: Record<string, string> = {}) {
  return handleIdentityOperation(op, new Request('http://autorite.identity.test/api/internal/identity', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: token ? `Bearer ${token}` : '',
      'x-forwarded-for': ip,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), {
    store: store!.client as unknown as StoreClient,
    tokens: { read: READ, write: WRITE },
    // Les écritures du magasin exigent une transaction : sans transacteur injecté,
    // le serveur refuse (503) au lieu d'écrire à moitié.
    transact: <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>) =>
      (store!.client as unknown as PrismaClient).$transaction(fn),
  });
}

let store: DisposableStore | null = null;
let unavailable = false;
let seq = 0;

describe.skipIf(!base)('serveur d’autorité — gardes effectives', () => {
  beforeAll(async () => {
    store = await createDisposableStore(base!, 'tempo_identity_server');
    if (!store) unavailable = true;
  }, 300_000);

  afterAll(async () => {
    await store?.close().catch(() => {});
    store = null;
  });

  beforeEach(() => {
    seq += 1;
    resetIdentityRateLimits();
  });

  async function newSubject(email: string, password = PW) {
    const created = await handleIdentityOperation(
      'create',
      new Request('http://autorite.identity.test/api/internal/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${WRITE}` },
        body: JSON.stringify({ email, password }),
      }),
      { store: store!.client as never, tokens: { read: READ, write: WRITE } },
    );
    const body = await created.json() as { subjectId?: string };
    if (!body.subjectId) throw new Error(`sujet de test non créé (${created.status})`);
    return body.subjectId;
  }

  it('opération inconnue : 404, sans toucher au magasin', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const response = await call('drop-database', {}, WRITE);
    expect(response.status).toBe(404);
    expect(await store!.client.identitySubject.count()).toBe(0);
  });

  it('jeton de lecture absent : indisponibilité technique (503), jamais un refus d’identifiants', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const response = await handleIdentityOperation(
      'authenticate',
      new Request('http://autorite.identity.test/api/internal/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'x@corp.fr', password: PW }),
      }),
      { store: store!.client as never, tokens: { read: '', write: WRITE } },
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe('authority_not_configured');
  });

  it('jeton unique pour les deux rôles : les mutations sont refusées (503)', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const same = await handleIdentityOperation(
      'set-status',
      new Request('http://autorite.identity.test/api/internal/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${READ}` },
        body: JSON.stringify({ subjectId: 'nimporte', status: 'DISABLED' }),
      }),
      { store: store!.client as never, tokens: { read: READ, write: READ } },
    );
    expect(same.status).toBe(503);
    expect((await same.json()).error).toBe('mutations_disabled');
  });

  it('jeton absent, vide ou erroné : 403 sur toutes les opérations', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const subjectId = await newSubject(`${RUN}-403-${seq}@corp.fr`);
    const cases: Array<[string, unknown, string]> = [
      ['authenticate', { login: 'x@corp.fr', password: PW }, ''],
      ['get-status', { subjectId }, ''],
      ['create', { email: `${RUN}-n-${seq}@corp.fr`, password: PW }, READ],
      ['set-password', { subjectId, password: 'Attaquant!Dev-42' }, READ],
      ['set-status', { subjectId, status: 'DISABLED' }, READ],
      ['delete', { subjectId }, READ],
      ['set-email', { subjectId, email: `${RUN}-vole-${seq}@corp.fr` }, READ],
      ['set-password', { subjectId, password: 'Attaquant!Dev-42' }, 'jeton-inconnu'],
    ];
    for (const [op, body, token] of cases) {
      const response = await call(op, body, token);
      expect(response.status, op).toBe(403);
    }
    const intact = await store!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(intact?.status).toBe('ACTIVE');
  });

  it('le jeton de lecture ne peut appeler AUCUNE opération d’écriture', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const subjectId = await newSubject(`${RUN}-role-${seq}@corp.fr`);
    for (const op of ['create', 'set-password', 'set-status', 'delete', 'set-email'] as const) {
      const response = await call(op, {
        subjectId,
        email: `${RUN}-autre-${seq}@corp.fr`,
        password: 'Attaquant!Dev-42',
        status: 'DISABLED',
      }, READ);
      expect(response.status, op).toBe(403);
      expect((await response.json()).error).toBe('forbidden');
    }
    const intact = await store!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(intact?.status).toBe('ACTIVE');
    expect(intact?.version).toBe(1);
  });

  it('corps trop volumineux : 413 déclaré et 413 réel', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_MAX_BODY_BYTES = '256';
    try {
      const declared = await call('authenticate', { login: 'x@corp.fr', password: 'a'.repeat(5000) }, READ, '203.0.113.11', {
        'content-length': '5000',
      });
      expect(declared.status).toBe(413);

      const hidden = await call('authenticate', { login: 'x@corp.fr', password: 'a'.repeat(5000) }, READ, '203.0.113.12');
      expect(hidden.status).toBe(413);
      expect((await hidden.json()).error).toBe('payload_too_large');
    } finally {
      delete process.env.TEMPO_IDENTITY_MAX_BODY_BYTES;
    }
  });

  it('corps illégal : 400 sans effet', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const subjectId = await newSubject(`${RUN}-400-${seq}@corp.fr`);
    expect((await call('authenticate', '{pas du json', READ)).status).toBe(400);
    expect((await call('authenticate', { login: '', password: PW }, READ)).status).toBe(400);
    expect((await call('set-status', { subjectId, status: 'SUPERADMIN' }, WRITE)).status).toBe(400);
    expect((await call('set-password', { subjectId, password: 'court' }, WRITE)).status).toBe(400);
    const intact = await store!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(intact?.version).toBe(1);
  });

  it('débit dépassé : 429, sans jamais révéler un secret', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '3';
    try {
      const ip = `203.0.113.${(seq % 200) + 20}`;
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const response = await call('authenticate', { login: 'inconnu@corp.fr', password: PW }, READ, ip);
        statuses.push(response.status);
      }
      expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
      expect(statuses[3]).toBe(429);
      const limited = await call('authenticate', { login: 'inconnu@corp.fr', password: PW }, READ, ip);
      expect(limited.status).toBe(429);
      expect((await limited.json()).error).toBe('rate_limited');
      // Un AUTRE compte n'est pas pénalisé par les échecs de celui-là. La borne qui
      // protège un compte ne dépend plus de la source : le même compte depuis une
      // autre adresse reste donc limité (revue 2 — sans cette règle, faire tourner
      // `x-forwarded-for` offrait un quota neuf à chaque tentative).
      const other = await call('authenticate', { login: 'voisin@corp.fr', password: PW }, READ, '198.51.100.4');
      expect(other.status).toBe(401);
    } finally {
      delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
    }
  });

  it('les connexions réussies n’épuisent jamais le quota de tout un environnement', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '5';
    try {
      const ip = `203.0.113.${(seq % 180) + 30}`;
      // Vingt personnes distinctes se connectent correctement depuis la même
      // source (cas réel : le processus DEV est une source unique). Aucune ne
      // doit être punie pour le trafic des autres.
      const hash = await hashPassword(PW);
      for (let i = 0; i < 20; i += 1) {
        const email = `${RUN}-legit-${i}-${seq}@corp.fr`;
        await store!.client.identitySubject.create({ data: { email, passwordHash: hash, status: 'ACTIVE' } });
        const response = await call('authenticate', { login: email, password: PW }, READ, ip);
        expect(response.status, `tentative ${i}`).toBe(200);
      }
    } finally {
      delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
    }
  }, 60_000);

  it('matraquage d’un compte : borné sur sa cible, sans pénaliser les autres', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '3';
    process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS = '4000';
    try {
      const ip = `203.0.113.${(seq % 180) + 60}`;
      const victim = `${RUN}-vise-${seq}@corp.fr`;
      await newSubject(victim);
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, ip)).status);
      }
      expect(statuses).toEqual([401, 401, 401, 429]);

      // Un autre compte visé depuis la même source garde son quota propre.
      const neighbour = `${RUN}-voisin-${seq}@corp.fr`;
      await newSubject(neighbour);
      expect((await call('authenticate', { login: neighbour, password: PW }, READ, ip)).status).toBe(200);

      // Pendant l'écran, la cible reste tenue à l'écart.
      expect((await call('authenticate', { login: victim, password: PW }, READ, ip)).status).toBe(429);

      // Passé l'écran, la personne qui connaît son mot de passe revient et remet
      // son compteur à zéro (aucun verrouillage durable du compte légitime).
      await new Promise((resolve) => setTimeout(resolve, 4200));
      expect((await call('authenticate', { login: victim, password: PW }, READ, ip)).status).toBe(200);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, ip)).status).toBe(401);
    } finally {
      delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
      delete process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS;
    }
  }, 60_000);

  it('la source est le dernier saut du mandataire : pas de quota vierge auto-inventé', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '2';
    process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS = '4000';
    try {
      const victim = `${RUN}-source-${seq}@corp.fr`;
      await newSubject(victim);
      // Le premier saut est choisi par l'appelant, le dernier par le mandataire :
      // changer le premier ne doit pas créer un compteur neuf.
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '198.51.100.9, 203.0.113.77')).status).toBe(401);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '192.0.2.5, 203.0.113.77')).status).toBe(401);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '203.0.113.77')).status).toBe(429);
    } finally {
      delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
      delete process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS;
    }
  }, 60_000);

  it('revue 2 : faire tourner x-forwarded-for ne renouvelle jamais le quota d’un compte', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '2';
    process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS = '4000';
    try {
      const victim = `${RUN}-xff-rotate-${seq}@corp.fr`;
      await newSubject(victim);
      // Sans mandataire déclaré, l'en-tête est ignoré ; et même cru, la borne par
      // compte n'en dépend pas : un attaquant ne gagne pas un quota neuf par
      // tentative en changeant sa « source ».
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '203.0.113.1')).status).toBe(401);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '203.0.113.2')).status).toBe(401);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '198.51.100.3')).status).toBe(429);
      expect((await call('authenticate', { login: victim, password: 'Mauvais!MotDePasse' }, READ, '192.0.2.4')).status).toBe(429);
      // La personne légitime qui connaît son mot de passe n'est pas bloquée par
      // les échecs d'un autre sur la même cible : le quota porte sur les échecs.
      const neighbour = `${RUN}-xff-voisin-${seq}@corp.fr`;
      await newSubject(neighbour);
      expect((await call('authenticate', { login: neighbour, password: PW }, READ, '203.0.113.9')).status).toBe(200);
    } finally {
      delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
      delete process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS;
    }
  }, 60_000);

  it('les variantes normalisées du login partagent le même quota malgré x-forwarded-for', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const previousLimit = process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
    const previousBlock = process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS;
    process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = '2';
    process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS = '60000';
    try {
      const victim = `${RUN}-normalisation-${seq}@corp.fr`;
      await newSubject(victim);
      // Le magasin accepte trim + minuscules ; le limiteur doit viser exactement
      // la même identité, sans créer un compteur par représentation du login.
      expect((await call('authenticate', { login: ` ${victim.toUpperCase()} `, password: PW }, READ)).status).toBe(200);
      const variants = [victim, ` ${victim.toUpperCase()}`, `${victim} `, `\t${victim}\n`];
      const statuses: number[] = [];
      for (const [index, login] of variants.entries()) {
        statuses.push((await call('authenticate', {
          login, password: 'Mauvais!MotDePasse',
        }, READ, `192.0.2.${index + 1}`)).status);
      }
      expect(statuses).toEqual([401, 401, 429, 429]);
      expect((await call('authenticate', { login: victim, password: PW }, READ, '198.51.100.1')).status).toBe(429);
    } finally {
      if (previousLimit === undefined) delete process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT;
      else process.env.TEMPO_IDENTITY_AUTH_RATE_LIMIT = previousLimit;
      if (previousBlock === undefined) delete process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS;
      else process.env.TEMPO_IDENTITY_AUTH_BLOCK_MS = previousBlock;
    }
  });

  it('corps énorme : refusé pendant la lecture, et compteurs bornés par cible', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    process.env.TEMPO_IDENTITY_MAX_BODY_BYTES = '512';
    try {
      const huge = new Request('http://autorite.identity.test/api/internal/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${READ}` },
        body: JSON.stringify({ login: `${RUN}-geant-${seq}@corp.fr`.padEnd(200_000, 'a'), password: PW }),
      });
      const response = await handleIdentityOperation('authenticate', huge, {
        store: store!.client as never, tokens: { read: READ, write: WRITE },
      });
      expect(response.status).toBe(413);

      // Mille requêtes sur la même cible ne créent qu'un nombre borné de compteurs.
      const before = identityRateLimitEntries();
      for (let i = 0; i < 50; i += 1) {
        await call('authenticate', { login: `${RUN}-memoire-${seq}@corp.fr`, password: 'Mauvais!MotDePasse' }, READ, '203.0.113.99');
      }
      expect(identityRateLimitEntries() - before).toBeLessThanOrEqual(4);
    } finally {
      delete process.env.TEMPO_IDENTITY_MAX_BODY_BYTES;
    }
  });

  it('reset du mot de passe d’un sujet désactivé : aucune réactivation implicite', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-desactive-${seq}@corp.fr`;
    const subjectId = await newSubject(email);
    expect((await call('set-status', { subjectId, status: 'DISABLED' }, WRITE)).status).toBe(200);

    const reset = await call('set-password', { subjectId, password: 'Nouveau!Pass-2026' }, WRITE);
    expect(reset.status).toBe(200);
    const stored = await store!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(stored?.status).toBe('DISABLED');
    expect(stored?.version).toBe(3);
    // Désactivé = personne ne se connecte, même avec le nouveau mot de passe.
    expect((await call('authenticate', { login: email, password: 'Nouveau!Pass-2026' }, READ)).status).toBe(401);
  });

  it('suppression : empreinte retirée, authentification impossible', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-supprime-${seq}@corp.fr`;
    const subjectId = await newSubject(email);
    expect((await call('delete', { subjectId }, WRITE)).status).toBe(200);
    const stored = await store!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(stored?.passwordHash).toBeNull();
    expect(stored?.status).toBe('DELETED');
    expect((await call('authenticate', { login: email, password: PW }, READ)).status).toBe(401);
  });

  it('sujet sans empreinte : jamais authentifiable', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-sans-empreinte-${seq}@corp.fr`;
    await store!.client.identitySubject.create({ data: { email, passwordHash: null, status: 'ACTIVE' } });
    const response = await call('authenticate', { login: email, password: '' }, READ);
    expect([400, 401]).toContain(response.status);
    const status = await call('get-status', { subjectId: (await store!.client.identitySubject.findUnique({ where: { email } }))!.id }, READ);
    expect(status.status).toBe(200);
  });

  it('get-status sur sujet inconnu : 404 explicite', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    expect((await call('get-status', { subjectId: 'inexistant' }, READ)).status).toBe(404);
    expect((await call('set-password', { subjectId: 'inexistant', password: PW }, WRITE)).status).toBe(404);
    expect((await call('delete', { subjectId: 'inexistant' }, WRITE)).status).toBe(404);
  });

  it('set-email en conflit d’adresse : 409, l’empreinte de l’autre reste intacte', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const taken = `${RUN}-pris-${seq}@corp.fr`;
    const mine = `${RUN}-mien-${seq}@corp.fr`;
    const victimId = await newSubject(taken);
    const mineId = await newSubject(mine);
    const before = await store!.client.identitySubject.findUnique({ where: { id: victimId } });

    const conflict = await call('set-email', { subjectId: mineId, email: taken }, WRITE);
    expect(conflict.status).toBe(409);
    const after = await store!.client.identitySubject.findUnique({ where: { id: victimId } });
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(after?.version).toBe(before?.version);
  });

  it('comparaison de jeton à temps constant : ni longueur ni contenu révélés', () => {
    expect(constantTimeEquals('a', 'a')).toBe(true);
    expect(constantTimeEquals('a', 'b')).toBe(false);
    expect(constantTimeEquals('', '')).toBe(true);
    expect(constantTimeEquals('', 'a')).toBe(false);
    expect(constantTimeEquals('a', 'aa')).toBe(false);
    expect(constantTimeEquals('ééé', 'ééé')).toBe(true);
    expect(constantTimeEquals('ééé', 'ééa')).toBe(false);
  });

  it('revue 2 : un caractère UTF-8 fragmenté conserve le mot de passe exact', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-utf8-${seq}@corp.fr`;
    const password = 'MotDePasse-é-2026!';
    await newSubject(email, password);
    const bytes = new TextEncoder().encode(JSON.stringify({ login: email, password }));
    const boundary = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, boundary));
      controller.enqueue(bytes.slice(boundary));
      controller.close();
    } });
    const request = new Request('http://autorite.identity.test/api/internal/identity/authenticate', {
      method: 'POST', headers: { authorization: `Bearer ${READ}`, 'content-type': 'application/json' },
      body, duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const response = await handleIdentityOperation('authenticate', request, {
      store: store!.client as never, tokens: { read: READ, write: WRITE },
    });
    expect(response.status).toBe(200);
  });

});
