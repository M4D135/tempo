import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const keys = [0, 1].map((index) => ({ ...generateKeyPairSync('rsa', { modulusLength: 2048 }), kid: `fixture-key-${index}` }));

/** Fournisseur HTTP éphémère, uniquement sur loopback. Les routes Tempo voient
 * un émetteur HTTPS public synthétique ; le test redirige seulement fetch à sa
 * frontière réseau. Les gardes d’URL et la cryptographie de production restent
 * exécutées sans exception de configuration. */
export async function oidcTestProvider(email: string) {
  const issuer = `https://oidc-${randomUUID()}.example.test`;
  const clientId = 'tempo-fixture', clientSecret = randomUUID();
  const redirectUrl = 'https://tempo.example.test/api/auth/oidc/callback';
  const codes = new Map<string, { nonce: string; challenge: string }>();
  const state = { keyIndex: 0, badSignature: false, claims: {} as Record<string, unknown>, lastIdToken: '', reuseIdToken: '',
    counters: { discovery: 0, authorize: 0, token: 0, jwks: 0, consumed: 0, pkceRejected: 0 } };
  const server = createServer(async (request, response) => {
    const json = (status: number, data: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(data)); };
    try {
      const url = new URL(request.url!, issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        state.counters.discovery++;
        return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] });
      }
      if (url.pathname === '/jwks') {
        state.counters.jwks++;
        const key = keys[state.keyIndex];
        return json(200, { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: key.kid, alg: 'RS256', use: 'sig' }] });
      }
      if (url.pathname === '/authorize') {
        state.counters.authorize++;
        const query = url.searchParams;
        if (query.get('client_id') !== clientId || query.get('redirect_uri') !== redirectUrl || query.get('response_type') !== 'code'
          || query.get('code_challenge_method') !== 'S256' || !query.get('nonce') || !query.get('state') || !query.get('code_challenge')) return json(400, { error: 'invalid_request' });
        const code = randomUUID();
        codes.set(code, { nonce: query.get('nonce')!, challenge: query.get('code_challenge')! });
        const target = new URL(redirectUrl); target.searchParams.set('code', code); target.searchParams.set('state', query.get('state')!);
        response.writeHead(302, { location: target.href }); return response.end();
      }
      if (url.pathname === '/token' && request.method === 'POST') {
        state.counters.token++;
        let body = '';
        for await (const chunk of request) { body += chunk.toString(); if (body.length > 8192) return json(413, { error: 'too_large' }); }
        const form = new URLSearchParams(body);
        const code = form.get('code') ?? '';
        const saved = codes.get(code);
        if (!saved || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== redirectUrl
          || request.headers.authorization !== `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`) return json(400, { error: 'invalid_grant' });
        if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== saved.challenge) {
          state.counters.pkceRejected++; return json(400, { error: 'invalid_grant' });
        }
        codes.delete(code); state.counters.consumed++;
        const now = Math.floor(Date.now() / 1000), key = keys[state.keyIndex];
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const unsigned = `${encode({ alg: 'RS256', kid: key.kid })}.${encode({ iss: issuer, sub: 'fixture-subject', aud: clientId, iat: now, exp: now + 300,
          nonce: saved.nonce, email, email_verified: true, ...state.claims })}`;
        const idToken = state.reuseIdToken || `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), state.badSignature ? keys[1 - state.keyIndex].privateKey : key.privateKey).toString('base64url')}`;
        state.lastIdToken = idToken;
        return json(200, { id_token: idToken, access_token: randomUUID(), token_type: 'Bearer', expires_in: 300 });
      }
      return json(404, { error: 'not_found' });
    } catch { return json(500, { error: 'fixture_error' }); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const nativeFetch = globalThis.fetch;
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== issuer) throw new Error('Destination réseau non prévue par le fournisseur de test.');
    return nativeFetch(new URL(url.pathname + url.search, localOrigin), { ...init, redirect: 'manual' });
  };
  return { issuer, clientId, clientSecret, redirectUrl, state, fetcher,
    close: () => new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}
