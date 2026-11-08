// Contrat d'URL du CLIENT de l'autorité d'identité.
//
// Ce fichier ne teste pas la logique d'authentification : il observe la VRAIE
// requête produite à la frontière `fetch`. Une configuration SERVIE ne contient
// que l'origine (`http://127.0.0.1:3400`) alors que Next ne sert les opérations
// que sous `/api/internal/identity/...`. Un client qui colle `/authenticate` à
// l'origine appelle une route inexistante : le 404 obtenu était ensuite relu
// comme une panne d'authentification, pendant qu'une sonde manuelle sur le bon
// chemin répondait « tout va bien ».
//
// Aucune base, aucun réseau, aucun processus : `globalThis.fetch` est remplacé
// et restauré, et l'environnement `TEMPO_IDENTITY_*` est rendu à l'identique
// après chaque test, y compris en cas d'échec.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getIdentityAuthority,
  IdentityForbiddenError,
  IdentityUnavailableError,
} from '@/server/identity/authority';

/**
 * Chemins attendus, écrits ICI en toutes lettres. Ils viennent du contrat des
 * routes — `src/app/api/internal/identity/**\/route.ts` — et non de la fonction
 * testée : les reconstruire avec elle aurait fait de ce fichier une tautologie
 * qui valide n'importe quelle erreur de construction.
 */
const AUTHENTICATE_PATH = '/api/internal/identity/authenticate';
const GET_STATUS_PATH = '/api/internal/identity/identities/get-status';

const ORIGIN = 'http://127.0.0.1:3400';

/** Les deux formes connues de la MÊME base d'autorité. */
const AUTHORITY_FORMS: ReadonlyArray<readonly [string, string]> = [
  ['origine seule (configuration servie, exigée par la garde VPS)', ORIGIN],
  ['base API complète (fournie par le pack Linux)', `${ORIGIN}/api/internal/identity`],
  ['base API complète, slash final toléré', `${ORIGIN}/api/internal/identity/`],
];

const READ_TOKEN = 'jeter-de-lecture-test';
const WRITE_TOKEN = 'jeter-d-ecriture-test';
const PASSWORD = 'mot-de-passe-de-test';

const ENV_KEYS = [
  'TEMPO_IDENTITY_AUTHORITY',
  'TEMPO_IDENTITY_AUTHORITY_URL',
  'TEMPO_IDENTITY_AUTHORITY_TOKEN',
  'TEMPO_IDENTITY_HOST_TOKEN',
  'TEMPO_IDENTITY_AUTHORITY_HOST',
  'TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS',
] as const;

interface Captured {
  url: string;
  method: string;
  authorization: string | null;
  contentType: string | null;
  body: string;
}

const savedEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;
let calls: Captured[] = [];

/** Processus CLIENT partagé : jamais hôte, et les deux jetons sont configurés
 *  distinctement pour vérifier que le client n'émet que celui de lecture. */
function configureClient(authorityUrl: string): void {
  process.env.TEMPO_IDENTITY_AUTHORITY = 'shared';
  delete process.env.TEMPO_IDENTITY_AUTHORITY_HOST;
  process.env.TEMPO_IDENTITY_AUTHORITY_URL = authorityUrl;
  process.env.TEMPO_IDENTITY_AUTHORITY_TOKEN = READ_TOKEN;
  process.env.TEMPO_IDENTITY_HOST_TOKEN = WRITE_TOKEN;
  process.env.TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS = '1500';
}

function stubFetch(respond: (call: Captured) => Response): void {
  globalThis.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const call: Captured = {
      url: raw,
      method: (init?.method ?? (input instanceof Request ? input.method : 'POST')).toUpperCase(),
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    return respond(call);
  };
}

const authenticated = (): Response => Response.json({
  subjectId: 'sujet-1',
  email: 'personne@tempo.lan',
  version: 3,
  organizationSlug: 'atelier',
});

/** Comparaisons rendues en booléens : une assertion qui échoue ne doit jamais
 *  recopier un jeton ou un mot de passe dans la sortie du test. */
const isBearer = (header: string | null, token: string): boolean => header === `Bearer ${token}`;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe.each(AUTHORITY_FORMS)('client partagé — %s', (_label, authorityUrl) => {
  it('authentifie exactement sur la route servie, sans préfixe doublé', async () => {
    configureClient(authorityUrl);
    stubFetch(() => authenticated());

    const result = await getIdentityAuthority().authenticate('Personne@Tempo.Lan', PASSWORD);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ORIGIN}${AUTHENTICATE_PATH}`);
    expect(calls[0].url.split('/api/internal/identity').length - 1).toBe(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].contentType).toBe('application/json');
    expect(isBearer(calls[0].authorization, READ_TOKEN)).toBe(true);
    expect(isBearer(calls[0].authorization, WRITE_TOKEN)).toBe(false);
    const sent = JSON.parse(calls[0].body) as Record<string, unknown>;
    expect(typeof sent.login).toBe('string');
    expect(typeof sent.password).toBe('string');
    expect(result).toMatchObject({ subjectId: 'sujet-1', version: 3, organizationSlug: 'atelier' });
  });

  it('lit l’état d’un sujet exactement sur la route servie', async () => {
    configureClient(authorityUrl);
    stubFetch(() => Response.json({ status: 'ACTIVE', version: 5 }));

    const state = await getIdentityAuthority().state('sujet-1');

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ORIGIN}${GET_STATUS_PATH}`);
    expect(calls[0].url.split('/api/internal/identity').length - 1).toBe(1);
    expect(isBearer(calls[0].authorization, READ_TOKEN)).toBe(true);
    expect(state).toEqual({ status: 'ACTIVE', version: 5 });
  });

  it('distingue un refus d’identifiants (401) d’une panne', async () => {
    configureClient(authorityUrl);
    stubFetch(() => new Response(null, { status: 401 }));

    await expect(getIdentityAuthority().authenticate('personne@tempo.lan', PASSWORD)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('ne laisse aucune voie d’écriture au client, sans émettre de requête', async () => {
    configureClient(authorityUrl);
    stubFetch(() => authenticated());
    const authority = getIdentityAuthority();

    await expect(authority.createIdentity({ email: 'x@y.lan', password: PASSWORD }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.adminSetPassword({ subjectId: 'sujet-1', password: PASSWORD }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.changePasswordWithProof({
      subjectId: 'sujet-1',
      userId: 'usager-1',
      currentPassword: PASSWORD,
      newPassword: 'nouveau-mot-de-passe-de-test',
    })).rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.setStatus({ subjectId: 'sujet-1', status: 'DISABLED' }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.deleteIdentity({ subjectId: 'sujet-1' }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.setEmail({ subjectId: 'sujet-1', email: 'x@y.lan' }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);

    expect(calls).toHaveLength(0);
  });
});

describe('configuration hors contrat — refusée avant toute requête', () => {
  const OFF_CONTRACT: ReadonlyArray<readonly [string, string]> = [
    ['chemin hors API', 'http://127.0.0.1:3400/api'],
    ['préfixe partiel', 'http://127.0.0.1:3400/api/internal'],
    ['préfixe doublé', 'http://127.0.0.1:3400/api/internal/identity/api/internal/identity'],
    ['chemin d’une route plutôt que sa base', 'http://127.0.0.1:3400/api/internal/identity/authenticate'],
    ['paramètre de requête', 'http://127.0.0.1:3400/api/internal/identity?debug=1'],
    ['fragment', 'http://127.0.0.1:3400/api/internal/identity#ok'],
    ['identifiants dans l’URL', 'http://quelqu-un:secret@127.0.0.1:3400'],
    ['schéma non HTTP', 'ftp://127.0.0.1:3400'],
    ['texte illisible', 'pas-une-url'],
  ];

  it.each(OFF_CONTRACT)('%s', async (_label, authorityUrl) => {
    configureClient(authorityUrl);
    stubFetch(() => authenticated());

    const failure = await getIdentityAuthority()
      .authenticate('personne@tempo.lan', PASSWORD)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(IdentityUnavailableError);
    // Aucune requête émise : une configuration incohérente ne doit pas se
    // payer en tentatives sur une route fantôme.
    expect(calls).toHaveLength(0);
    const message = (failure as Error).message;
    expect(message.includes(READ_TOKEN)).toBe(false);
    expect(message.includes(WRITE_TOKEN)).toBe(false);
    expect(message.includes(PASSWORD)).toBe(false);
    expect(message.includes('personne@tempo.lan')).toBe(false);
    // Le message nomme la forme attendue : l'exploitant sait quoi corriger.
    expect(message.includes('autorit')).toBe(true);
  });

  it('refuse une autorité non configurée sans appeler personne', async () => {
    configureClient('');
    stubFetch(() => authenticated());

    await expect(getIdentityAuthority().authenticate('personne@tempo.lan', PASSWORD))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
    expect(calls).toHaveLength(0);
  });

  it('refuse un jeton de lecture manquant sans appeler personne', async () => {
    configureClient(ORIGIN);
    delete process.env.TEMPO_IDENTITY_AUTHORITY_TOKEN;
    stubFetch(() => authenticated());

    const failure = await getIdentityAuthority()
      .authenticate('personne@tempo.lan', PASSWORD)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(IdentityUnavailableError);
    expect((failure as Error).message.includes('jeton')).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('pannes réelles — jamais lues comme un mauvais mot de passe', () => {
  it('traduit le 404 d’une route absente en panne technique', async () => {
    configureClient(ORIGIN);
    stubFetch(() => new Response(null, { status: 404 }));

    const failure = await getIdentityAuthority()
      .authenticate('personne@tempo.lan', PASSWORD)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(IdentityUnavailableError);
    expect(calls).toHaveLength(1);
  });

  it('traduit une erreur 5xx en panne technique', async () => {
    configureClient(ORIGIN);
    stubFetch(() => new Response(null, { status: 503 }));

    await expect(getIdentityAuthority().authenticate('personne@tempo.lan', PASSWORD))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it('signale un jeton refusé (403) comme une erreur de déploiement', async () => {
    configureClient(ORIGIN);
    stubFetch(() => new Response(null, { status: 403 }));

    const failure = await getIdentityAuthority()
      .authenticate('personne@tempo.lan', PASSWORD)
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(IdentityUnavailableError);
    expect((failure as IdentityUnavailableError).misconfigured).toBe(true);
  });

  it('rend une panne réseau comme une panne, sans la confondre avec un refus', async () => {
    configureClient(ORIGIN);
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await expect(getIdentityAuthority().authenticate('personne@tempo.lan', PASSWORD))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it.each([
    ['corps vide', {}],
    ['sujet absent', { version: 1 }],
    ['version absente', { subjectId: 'sujet-1' }],
    ['version non entière', { subjectId: 'sujet-1', version: 1.5 }],
    ['version hors plage', { subjectId: 'sujet-1', version: 2_147_483_648 }],
  ])('rejette une réponse d’authentification incohérente : %s', async (_label, payload) => {
    configureClient(ORIGIN);
    stubFetch(() => Response.json(payload));

    await expect(getIdentityAuthority().authenticate('personne@tempo.lan', PASSWORD))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it('lit un sujet inconnu (404 sur get-status) comme une absence, non comme une panne', async () => {
    configureClient(ORIGIN);
    stubFetch(() => new Response(null, { status: 404 }));

    await expect(getIdentityAuthority().state('sujet-inconnu')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('rejette un état incohérent plutôt que de supposer le compte valide', async () => {
    configureClient(ORIGIN);
    stubFetch(() => Response.json({ status: 'PEUT-ETRE', version: 1 }));

    await expect(getIdentityAuthority().state('sujet-1'))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it('ne consulte pas l’autorité pour un sujet vide', async () => {
    configureClient(ORIGIN);
    stubFetch(() => Response.json({ status: 'ACTIVE', version: 1 }));

    await expect(getIdentityAuthority().state('')).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });
});
