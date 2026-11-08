// Constat R3 : textes publics par organisation (information des personnes,
// déclaration d'accessibilité). Saisis par l'administration (user.manage),
// stockés dans Organization.settings.legalTexts sous le verrou d'organisation
// (rapport G §12), audités à chaque enregistrement. Les pages publiques ne
// lisent que le texte de l'organisation désignée sans ambiguïté.

import { createHash } from 'node:crypto';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import {
  LegalTextError, isLegalTextKind, legalTextLinks, legalTextsWith, normalizeLegalTextBody, normalizeWorkspaceCode, readLegalTexts,
  type LegalText, type LegalTextKind, type LegalTextLink, type LegalTexts,
} from '@/server/domain/legal-texts';
import { audit } from './audit';
import { DomainError, forbidden } from './errors';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';

type Actor = { id: string; organizationId: string };

/** Textes de l'organisation de l'acteur (lecture interne, aucun droit accordé). */
export async function getLegalTexts(organizationId: string): Promise<LegalTexts> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  return readLegalTexts(organization?.settings);
}

/** Liens des textes publiés de l'organisation d'une personne connectée. */
export async function getLegalTextLinksForOrganization(organizationId: string): Promise<LegalTextLink[]> {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { slug: true, settings: true } });
  return organization ? legalTextLinks(organization.slug, readLegalTexts(organization.settings)) : [];
}

/**
 * Organisation d'une page publique, désignée comme par le formulaire de
 * demande de compte : code d'espace explicite, sinon l'unique organisation de
 * l'instance. Code inconnu, invalide ou instance à plusieurs organisations
 * sans code : aucune organisation, jamais une autre par défaut.
 */
async function resolvePublicOrganization(espace: unknown) {
  const code = normalizeWorkspaceCode(espace);
  if (!code.ok) return null;
  const select = { name: true, slug: true, timezone: true, settings: true } as const;
  if (code.slug) return db.organization.findUnique({ where: { slug: code.slug }, select });
  const organizations = await db.organization.findMany({ orderBy: { createdAt: 'asc' }, take: 2, select });
  return organizations.length === 1 ? organizations[0] : null;
}

export interface PublicLegalText {
  organization: { name: string; slug: string; timezone: string };
  text: LegalText;
}

/** Texte d'une page publique, ou null : la page répond alors 404. */
export async function getPublicLegalText(kind: LegalTextKind, espace: unknown): Promise<PublicLegalText | null> {
  if (!isLegalTextKind(kind)) return null;
  const organization = await resolvePublicOrganization(espace);
  const text = organization ? readLegalTexts(organization.settings)[kind] : null;
  if (!organization || !text) return null;
  return { organization: { name: organization.name, slug: organization.slug, timezone: organization.timezone }, text };
}

/** Liens publics (vitrine, formulaire de demande de compte) ; vide si rien n'est publié. */
export async function getPublicLegalTextLinks(espace: unknown): Promise<LegalTextLink[]> {
  const organization = await resolvePublicOrganization(espace);
  return organization ? legalTextLinks(organization.slug, readLegalTexts(organization.settings)) : [];
}

/** Empreinte auditée : longueur et SHA-256, jamais le texte lui-même. */
function fingerprint(text: LegalText | null) {
  return text ? { length: text.body.length, sha256: createHash('sha256').update(text.body).digest('hex') } : null;
}

/**
 * Enregistre (ou retire, si vide) un texte public de l'organisation de
 * l'acteur. Un texte identique n'est ni réécrit ni audité.
 */
export async function setLegalText(actor: Actor, kind: LegalTextKind, rawBody: unknown, now: Date = new Date()): Promise<LegalText | null> {
  if (!isLegalTextKind(kind)) throw new DomainError('invalid_legal_text_kind', 'Ce texte est inconnu. Rechargez la page puis recommencez.', 400);
  if (!(await checkPermission(actor.id, 'user.manage'))) {
    throw forbidden('Les textes publics de l’organisation sont réservés à l’administration (droit « Gérer les utilisateurs »).');
  }
  let body: string | null;
  try {
    body = normalizeLegalTextBody(rawBody);
  } catch (error) {
    if (error instanceof LegalTextError) throw new DomainError(error.code, error.message, 400);
    throw error;
  }
  return withSerializable(async (tx) => {
    const current = await lockOrganizationSettings(tx, actor.organizationId);
    const before = readLegalTexts(current)[kind];
    if ((before?.body ?? null) === body) return before;
    const after = body ? { body, updatedAt: now.toISOString() } : null;
    await tx.organization.update({
      where: { id: actor.organizationId },
      data: { settings: { ...current, legalTexts: legalTextsWith(current, kind, after) } },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: after ? 'legal_text.update' : 'legal_text.remove',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      data: { kind, before: fingerprint(before), after: fingerprint(after) },
    }, tx);
    return after;
  });
}
