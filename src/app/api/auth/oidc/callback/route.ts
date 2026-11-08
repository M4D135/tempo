import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { after } from 'next/server';
import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import { clientIp, createSession } from '@/server/auth';
import { recordLoginFailure } from '@/lib/audit';
import { takeRateLimit } from '@/lib/rate-limit';
import {
  OIDC_STATE_COOKIE,
  OidcTokenError,
  bindOidcConfigurationToTenant,
  decodeOidcState,
  discoverProvider,
  loadJwks,
  oidcConfigurationFingerprint,
  resolveOidcConfiguration,
  verifyIdToken,
} from '@/server/oidc';

export const dynamic = 'force-dynamic';

function loginRedirect(code: string): NextResponse {
  const url = new URL('/login', process.env.APP_BASE_URL || 'http://127.0.0.1:3000');
  url.searchParams.set('sso', code);
  return NextResponse.redirect(url);
}

/**
 * Audit d'un échec de connexion (P0-5) : fire-and-forget, ne bloque jamais
 * le flux. organizationId null = événement global, visible par l'opérateur.
 */
async function auditFailure(reason: string, extra: Record<string, unknown> = {}) {
  const ip = await clientIp();
  after(() => recordLoginFailure('auth.login_failed', { reason, ip, ...extra }));
}

interface TokenEndpointResponse {
  id_token?: unknown;
  access_token?: unknown;
  token_type?: unknown;
}

/** Constat S3 : route anonyme. Débit borné par IP ; les refus sans enjeu
 * (SSO inactive, code manquant) vont au journal applicatif, pas en base. */
const CALLBACK_LIMIT_PER_MINUTE = 30;

export async function GET(request: Request) {
  const ip = await clientIp();
  if (!takeRateLimit(`oidc-callback:${ip}`, CALLBACK_LIMIT_PER_MINUTE, 60_000).allowed) {
    logger.warn({ reason: 'rate_limited' }, 'oidc.callback_rejected');
    return loginRedirect('rate_limited');
  }
  const configuration = await bindOidcConfigurationToTenant(
    await resolveOidcConfiguration(),
  );
  if (!configuration) {
    logger.warn({ reason: 'sso_inactive' }, 'oidc.callback_rejected');
    return loginRedirect('inactive');
  }

  const url = new URL(request.url);
  const errorParam = url.searchParams.get('error');
  if (errorParam) {
    // Chaîne fournie par le client : bornée et réduite à un code d'erreur.
    const providerError = errorParam.slice(0, 64).replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown';
    await auditFailure('provider_error', { providerError });
    return loginRedirect('provider');
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) {
    logger.warn({ reason: 'missing_code' }, 'oidc.callback_rejected');
    return loginRedirect('missing_code');
  }

  const jar = await cookies();
  const stateCookie = jar.get(OIDC_STATE_COOKIE)?.value;
  jar.delete(OIDC_STATE_COOKIE);
  let session;
  try {
    session = decodeOidcState(configuration.clientSecret, stateCookie, state);
    if (
      session.organizationId !== configuration.organizationId
      || session.configurationFingerprint !== oidcConfigurationFingerprint(configuration)
    ) {
      throw new OidcTokenError('bad_state', 'La configuration SSO a changé. Recommencez.');
    }
  } catch (error) {
    logger.warn({ reason: (error as OidcTokenError).code }, 'oidc.state_rejected');
    await auditFailure('state_rejected', { code: (error as OidcTokenError).code });
    return loginRedirect('state');
  }

  try {
    const metadata = await discoverProvider(configuration.issuer);
    const tokenResponse = await fetch(metadata.tokenEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${configuration.clientId}:${configuration.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: configuration.redirectUrl,
        code_verifier: session.codeVerifier,
      }),
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
    if (!tokenResponse.ok) {
      logger.warn({ status: tokenResponse.status }, 'oidc.token_exchange_failed');
      await auditFailure('exchange_failed', { status: tokenResponse.status });
      return loginRedirect('exchange');
    }
    const tokens = await tokenResponse.json() as TokenEndpointResponse;
    if (typeof tokens.id_token !== 'string') {
      await auditFailure('no_id_token');
      return loginRedirect('no_id_token');
    }

    const tokenInput = {
      idToken: tokens.id_token,
      issuer: configuration.issuer,
      audience: configuration.clientId,
      nonce: session.nonce,
    };
    let claims;
    try {
      claims = verifyIdToken({ ...tokenInput, jwks: await loadJwks(metadata.jwksUri) });
    } catch (error) {
      if (!(error instanceof OidcTokenError) || error.code !== 'unknown_key') throw error;
      // Une rotation de clé ne doit pas attendre les 15 minutes du cache.
      // Un seul nouvel essai, avec renouvellement mutualisé et borné par URI.
      claims = verifyIdToken({
        ...tokenInput,
        jwks: await loadJwks(metadata.jwksUri, undefined, { refresh: true }),
      });
    }
    if (!claims.email) {
      await auditFailure('no_email');
      return loginRedirect('no_email');
    }
    // Le compte local est relié par email : l'absence du claim de vérification
    // ne constitue pas une preuve. Refuser aussi `null` évite qu'un fournisseur
    // permissif puisse relier une adresse non vérifiée à un compte Tempo.
    if (claims.emailVerified !== true) {
      await auditFailure('email_unverified', { email: claims.email });
      return loginRedirect('email_unverified');
    }

    const user = await db.user.findFirst({
      where: {
        organizationId: configuration.organizationId,
        email: claims.email,
      },
    });
    if (!user || user.status !== 'ACTIVE' || user.deletedAt) {
      await auditFailure('unknown_account', { email: claims.email });
      return loginRedirect('unknown_account');
    }

    await createSession(user.id);
    after(() =>
      db.auditEvent.create({
        data: {
          organizationId: user.organizationId,
          actorId: user.id,
          action: 'auth.login_oidc',
          subjectType: 'user',
          subjectId: user.id,
          data: { subject: claims.sub },
        },
      }).catch(() => {}),
    );
    const home = new URL('/accueil', process.env.APP_BASE_URL || 'http://127.0.0.1:3000');
    return NextResponse.redirect(home);
  } catch (error) {
    if (error instanceof OidcTokenError) {
      logger.warn({ code: error.code }, 'oidc.token_rejected');
      await auditFailure('token_rejected', { code: error.code });
      return loginRedirect(error.code);
    }
    logger.error({ error }, 'oidc.callback_failed');
    await auditFailure('unavailable');
    return loginRedirect('unavailable');
  }
}
