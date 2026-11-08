import { secureAuthCookie } from '@/lib/local-http-development';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { publicRouteLimited } from '@/server/api';
import {
  OIDC_STATE_COOKIE,
  OIDC_STATE_TTL_SECONDS,
  buildAuthorizationUrl,
  bindOidcConfigurationToTenant,
  discoverProvider,
  encodeOidcState,
  oidcConfigurationFingerprint,
  resolveOidcConfiguration,
  pkceChallenge,
  randomToken,
} from '@/server/oidc';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  // Constat S4 : route publique, budget dédié par adresse IP.
  if (publicRouteLimited(request, 'oidc-start', 30)) {
    return NextResponse.redirect(new URL('/login?sso=rate_limited', process.env.APP_BASE_URL || 'http://127.0.0.1:3000'));
  }
  const configuration = await bindOidcConfigurationToTenant(
    await resolveOidcConfiguration(),
  );
  if (!configuration) {
    return NextResponse.redirect(new URL('/login?sso=inactive', process.env.APP_BASE_URL || 'http://127.0.0.1:3000'));
  }
  const metadata = await discoverProvider(configuration.issuer);
  const { cookieValue, payload } = encodeOidcState(configuration.clientSecret, {
    state: randomToken(24),
    nonce: randomToken(24),
    codeVerifier: randomToken(48),
    organizationId: configuration.organizationId,
    configurationFingerprint: oidcConfigurationFingerprint(configuration),
  });
  const jar = await cookies();
  jar.set(OIDC_STATE_COOKIE, cookieValue, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureAuthCookie(),
    path: '/',
    maxAge: OIDC_STATE_TTL_SECONDS,
  });
  return NextResponse.redirect(buildAuthorizationUrl({
    authorizationEndpoint: metadata.authorizationEndpoint,
    clientId: configuration.clientId,
    redirectUrl: configuration.redirectUrl,
    scopes: configuration.scopes,
    state: payload.state,
    nonce: payload.nonce,
    codeChallenge: pkceChallenge(payload.codeVerifier),
  }));
}
