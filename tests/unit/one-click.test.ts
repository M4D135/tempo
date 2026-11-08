import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgeOneClickToken, readOneClickToken } from '@/server/services/notify-emails';

const base = {
  requestId: 'req_1',
  approverId: 'user_1',
  version: 3,
  action: 'approve' as const,
};

const initialTempoEnvironment = process.env.TEMPO_ENV;
const initialActionSecret = process.env.MAIL_ACTION_SECRET;

function restoreEnvironment(): void {
  if (initialTempoEnvironment === undefined) delete process.env.TEMPO_ENV;
  else process.env.TEMPO_ENV = initialTempoEnvironment;
  if (initialActionSecret === undefined) delete process.env.MAIL_ACTION_SECRET;
  else process.env.MAIL_ACTION_SECRET = initialActionSecret;
}

describe('jetons de décision en un clic', () => {
  beforeEach(() => {
    process.env.TEMPO_ENV = 'prod';
    process.env.MAIL_ACTION_SECRET = randomBytes(32).toString('base64url');
  });

  afterEach(restoreEnvironment);

  // Constat X7 : un jeton DEV ou staging est refusé en PROD, même secret.
  it('refuse un jeton émis par un autre environnement', () => {
    process.env.TEMPO_ENV = 'dev';
    const fromDev = forgeOneClickToken(base);
    process.env.TEMPO_ENV = 'staging';
    const fromStaging = forgeOneClickToken(base);
    process.env.TEMPO_ENV = 'prod';
    expect(readOneClickToken(fromDev)).toBeNull();
    expect(readOneClickToken(fromStaging)).toBeNull();
    expect(readOneClickToken(forgeOneClickToken(base))).toMatchObject({ ...base, env: 'prod' });
  });

  it('forge puis relit un jeton valide', () => {
    const token = forgeOneClickToken(base);
    const payload = readOneClickToken(token);
    expect(payload).toMatchObject(base);
  });

  it('rejette un jeton falsifié', () => {
    const token = forgeOneClickToken(base);
    const tampered = `${token.slice(0, -4)}AAAA`;
    expect(readOneClickToken(tampered)).toBeNull();
  });

  it('rejette un jeton expiré (TTL 3 jours)', () => {
    const now = Date.now();
    const token = forgeOneClickToken(base, now - 4 * 24 * 60 * 60 * 1000);
    expect(readOneClickToken(token, now)).toBeNull();
  });

  it('rejette un jeton tronqué ou sans signature', () => {
    expect(readOneClickToken('nimportequoi')).toBeNull();
    expect(readOneClickToken('abc.def')).toBeNull();
  });

  it('rejette une action inconnue', () => {
    const now = Date.now();
    const token = forgeOneClickToken({ ...base, action: 'approve' }, now);
    expect(readOneClickToken(`${token.slice(0, -1)}x`, now)).toBeNull();
  });

  it('ne relit pas un jeton avec un autre secret', () => {
    const token = forgeOneClickToken(base);
    process.env.MAIL_ACTION_SECRET = randomBytes(32).toString('base64url');
    expect(readOneClickToken(token)).toBeNull();
  });

  it('refuse de signer et vérifier hors dev lorsque le secret est absent', () => {
    delete process.env.MAIL_ACTION_SECRET;
    expect(() => forgeOneClickToken(base)).toThrow(/MAIL_ACTION_SECRET/);
    expect(() => readOneClickToken('corps.signature')).toThrow(/MAIL_ACTION_SECRET/);
  });

  it('refuse un secret trop faible hors dev', () => {
    process.env.TEMPO_ENV = 'staging';
    process.env.MAIL_ACTION_SECRET = 'trop-court';
    expect(() => forgeOneClickToken(base)).toThrow(/au moins 32 octets/);
  });

  it('utilise en dev un secret aléatoire stable pour le processus', () => {
    process.env.TEMPO_ENV = 'dev';
    delete process.env.MAIL_ACTION_SECRET;
    const token = forgeOneClickToken(base);
    expect(readOneClickToken(token)).toMatchObject(base);
  });
});
