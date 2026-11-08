// Constat S7 : secret client SSO chiffré au repos, lecture tolérante d'un
// secret encore en clair, refus d'enregistrer sans clé hors développement.
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSsoSecret, sealSsoSecret } from '@/server/sso-secret';

describe('secret client SSO au repos', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('chiffre puis relit le secret, et lit encore un ancien secret en clair', () => {
    vi.stubEnv('SSO_SECRET_KEY', randomBytes(32).toString('base64'));
    const sealed = sealSsoSecret('secret-client-synthetique');
    expect(sealed).toMatch(/^enc:v1:/);
    expect(sealed).not.toContain('secret-client-synthetique');
    expect(sealSsoSecret(sealed)).toBe(sealed);
    expect(openSsoSecret(sealed)).toBe('secret-client-synthetique');
    expect(openSsoSecret('ancien-secret-en-clair')).toBe('ancien-secret-en-clair');
    const [prefix, version, iv, tag, data] = sealed.split(':');
    expect(openSsoSecret([prefix, version, iv, tag, `${data}AA`].join(':'))).toBeNull();
  });

  it('refuse d’enregistrer sans clé hors développement ; un chiffré sans clé est illisible', () => {
    vi.stubEnv('SSO_SECRET_KEY', randomBytes(32).toString('base64'));
    const sealed = sealSsoSecret('secret');
    vi.stubEnv('SSO_SECRET_KEY', '');
    vi.stubEnv('TEMPO_ENV', 'prod');
    expect(() => sealSsoSecret('secret')).toThrow('SSO_SECRET_KEY');
    expect(openSsoSecret(sealed)).toBeNull();
    vi.stubEnv('TEMPO_ENV', 'dev');
    expect(sealSsoSecret('secret')).toBe('secret');
  });
});
