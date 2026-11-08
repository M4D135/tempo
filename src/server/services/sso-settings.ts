// Réglages SSO (OIDC) administrables depuis le menu Administration.
// Stockés dans Organization.settings.sso — le secret vit en base comme un
// hash de mot de passe, jamais retourné complet en lecture : seule sa
// présence est exposée. L'environnement (OIDC_*) reste prioritaire en repli.

import { db } from '@/server/db';
import { sealSsoSecret, SsoSecretKeyError } from '@/server/sso-secret';
import { assertExternalOidcUrl } from '@/server/oidc';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { DomainError, forbidden } from '@/server/services/errors';
import { lockOrganizationSettings } from '@/server/services/organization-settings';
import { withSerializable } from '@/server/services/transactions';

type SsoActor = { id: string; organizationId: string };

export interface SsoSettingsInput {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret?: string; // facultatif en édition : absent = inchangé
  scopes: string;
}

export interface SsoSettingsView {
  enabled: boolean;
  issuer: string;
  clientId: string;
  scopes: string;
  secretConfigured: boolean;
  redirectUrl: string;
  /** Vrai quand la configuration courante est complète et activable. */
  complete: boolean;
}

const HTTPS = /^https:\/\/[^\s]+$/i;

export function normalizeSsoSettings(input: SsoSettingsInput): {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  scopes: string;
} {
  const issuer = input.issuer?.trim().replace(/\/+$/, '') ?? '';
  if (issuer && !HTTPS.test(issuer)) {
    throw new DomainError('invalid_issuer', 'L’URL de l’émetteur doit commencer par https://');
  }
  if (issuer) {
    try { assertExternalOidcUrl(issuer, 'Émetteur'); }
    catch { throw new DomainError('invalid_issuer', 'L’émetteur doit être une adresse https publique : aucune adresse interne, locale ou privée.'); }
  }
  if (input.enabled && (!issuer || !input.clientId?.trim())) {
    throw new DomainError(
      'incomplete_sso',
      'Pour activer le SSO, renseignez au moins l’émetteur et l’identifiant client.',
    );
  }
  const scopes = input.scopes?.trim() || 'openid email profile';
  if (!scopes.split(/\s+/).includes('openid')) {
    throw new DomainError('invalid_scopes', 'Les scopes doivent contenir « openid ».');
  }
  return {
    enabled: input.enabled === true,
    issuer,
    clientId: input.clientId?.trim() ?? '',
    clientSecret: input.clientSecret?.trim() ? input.clientSecret.trim() : null,
    scopes,
  };
}

export async function getSsoSettingsView(
  organizationId: string,
): Promise<SsoSettingsView> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  const sso = (organization?.settings as Record<string, unknown> | null)?.sso as {
    enabled?: unknown; issuer?: unknown; clientId?: unknown;
    clientSecret?: unknown; scopes?: unknown;
  } | undefined;
  const baseUrl = (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const view: SsoSettingsView = {
    enabled: sso?.enabled === true,
    issuer: typeof sso?.issuer === 'string' ? sso.issuer : '',
    clientId: typeof sso?.clientId === 'string' ? sso.clientId : '',
    scopes: typeof sso?.scopes === 'string' ? sso.scopes : 'openid email profile',
    secretConfigured: typeof sso?.clientSecret === 'string' && sso.clientSecret.length > 0,
    redirectUrl: `${baseUrl}/api/auth/oidc/callback`,
    complete: false,
  };
  view.complete = view.enabled
    && !!view.issuer
    && !!view.clientId
    && view.secretConfigured;
  return view;
}

export async function setSsoSettings(
  actor: SsoActor,
  input: SsoSettingsInput,
): Promise<SsoSettingsView> {
  if (!(await checkPermission(actor.id, 'user.manage'))) {
    throw forbidden('Régler la connexion SSO est réservé à l’administration.');
  }
  const normalized = normalizeSsoSettings(input);
  // Rapport G §12 : verrou d'organisation et relecture fraîche dans la
  // transaction ; un autre réglage enregistré en même temps n'est plus effacé.
  await withSerializable(async (tx) => {
    const current = await lockOrganizationSettings(tx, actor.organizationId);
    const previous = current.sso as Record<string, unknown> | undefined;
    const secret = normalized.clientSecret
      ?? (typeof previous?.clientSecret === 'string' ? previous.clientSecret : '');
    if (normalized.enabled && !secret) {
      throw new DomainError(
        'incomplete_sso',
        'Pour activer le SSO, renseignez aussi le secret client.',
      );
    }
    // Constat S7 : le secret est chiffré au repos (un ancien secret en clair
    // l'est au premier enregistrement).
    let sealed: string;
    try {
      sealed = sealSsoSecret(secret);
    } catch (error) {
      if (error instanceof SsoSecretKeyError) throw new DomainError('sso_secret_key_missing', error.message, 409);
      throw error;
    }
    await tx.organization.update({
      where: { id: actor.organizationId },
      data: {
        settings: {
          ...current,
          sso: {
            enabled: normalized.enabled,
            issuer: normalized.issuer,
            clientId: normalized.clientId,
            clientSecret: sealed,
            scopes: normalized.scopes,
          },
        },
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'sso.update',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      // Le secret ne passe JAMAIS dans le journal : avant/après sans valeur.
      data: {
        enabled: normalized.enabled,
        issuer: normalized.issuer,
        clientId: normalized.clientId,
        secretChanged: normalized.clientSecret != null,
      },
    }, tx);
  });
  return getSsoSettingsView(actor.organizationId);
}
