// Constat R3 (rapport H §4 et §9) : information des personnes et déclaration
// d'accessibilité, éditables par l'administration de chaque organisation.
// Aucun texte par défaut : la page répond 404 tant que rien n'est publié, et
// une page publique ne montre jamais le texte d'une autre organisation.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { LEGAL_TEXT_MAX_LENGTH } from '@/server/domain/legal-texts';
import { getLegalTextLinksForOrganization, getPublicLegalTextLinks, setLegalText } from '@/server/services/legal-texts';
import PrivacyPage from '@/app/(public)/confidentialite/page';
import AccessibilityPage from '@/app/(public)/accessibilite/page';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({ ...(await original<typeof import('@/server/auth')>()), requireUser: auth.requireUser }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// Visiteur sans session : la page publique lit la session pour proposer le
// retour à l'application installée (relecture croisée, lot 18).
vi.mock('next/headers', async (original) => ({ ...(await original<typeof import('next/headers')>()), cookies: async () => ({ get: () => undefined }) }));

const RUN = `legal-texts-${Date.now()}`;
const SLUG_A = `${RUN}-a`;
const SLUG_B = `${RUN}-b`;
const NOT_FOUND = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };
const render = async (page: Promise<unknown>) => renderToStaticMarkup(await page as Parameters<typeof renderToStaticMarkup>[0]);
const params = (espace?: string) => Promise.resolve(espace === undefined ? {} : { espace });

describe.skipIf(!process.env.DATABASE_URL)('textes publics par organisation (R3)', () => {
  const organizationIds: string[] = [];
  let adminA: User;
  let employeeA: User;
  let adminB: User;

  beforeAll(async () => {
    for (const [slug, name] of [[SLUG_A, 'Organisation Alpha'], [SLUG_B, 'Organisation Bêta']] as const) {
      organizationIds.push((await db.organization.create({ data: { slug, name, settings: { sso: { enabled: false, clientId: 'garde' } } } })).id);
    }
    const [orgA, orgB] = organizationIds;
    const roleA = await db.aclRole.create({ data: { organizationId: orgA, name: 'Administration', permissions: ['user.manage'] } });
    const roleB = await db.aclRole.create({ data: { organizationId: orgB, name: 'Administration', permissions: ['user.manage'] } });
    const employeeRole = await db.aclRole.create({ data: { organizationId: orgA, name: 'Collaborateur', permissions: ['request.create.self', 'retention.manage'] } });
    adminA = await db.user.create({ data: { organizationId: orgA, email: `${RUN}-admin-a@test.local`, firstName: 'Ada', lastName: 'Alpha' } });
    employeeA = await db.user.create({ data: { organizationId: orgA, email: `${RUN}-employe-a@test.local`, firstName: 'Eli', lastName: 'Alpha' } });
    adminB = await db.user.create({ data: { organizationId: orgB, email: `${RUN}-admin-b@test.local`, firstName: 'Bea', lastName: 'Beta' } });
    await db.userAclRole.createMany({ data: [{ userId: adminA.id, roleId: roleA.id }, { userId: employeeA.id, roleId: employeeRole.id }, { userId: adminB.id, roleId: roleB.id }] });
  });

  afterAll(async () => {
    if (!organizationIds.length) return;
    const where = { organizationId: { in: organizationIds } };
    await db.auditEvent.deleteMany({ where });
    await db.userAclRole.deleteMany({ where: { user: where } });
    await db.user.deleteMany({ where });
    await db.aclRole.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: organizationIds } } });
  });

  it('ne publie rien par défaut : pages en 404, aucun lien', async () => {
    await expect(PrivacyPage({ searchParams: params(SLUG_A) })).rejects.toMatchObject(NOT_FOUND);
    await expect(AccessibilityPage({ searchParams: params(SLUG_A) })).rejects.toMatchObject(NOT_FOUND);
    expect(await getLegalTextLinksForOrganization(organizationIds[0])).toEqual([]);
    expect(await getPublicLegalTextLinks(SLUG_A)).toEqual([]);
  });

  it('réserve l’enregistrement à l’administration, sans rien écrire', async () => {
    await expect(setLegalText(employeeA, 'privacy', 'Texte non autorisé')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    const { settings } = await db.organization.findUniqueOrThrow({ where: { id: organizationIds[0] }, select: { settings: true } });
    expect(settings).toEqual({ sso: { enabled: false, clientId: 'garde' } });
    expect(await db.auditEvent.count({ where: { organizationId: organizationIds[0] } })).toBe(0);
  });

  it('enregistre le texte dans l’organisation de l’acteur, audité sans son contenu', async () => {
    const body = '## Responsable\nService RH Alpha\n\n- identité\n- pointages\n\n<script>alert(1)</script>';
    const saved = await setLegalText(adminA, 'privacy', `${body}\r\n\r\n\r\n`, new Date('2026-10-04T08:00:00.000Z'));
    expect(saved).toEqual({ body, updatedAt: '2026-10-04T08:00:00.000Z' });

    const [orgA, orgB] = await Promise.all(organizationIds.map((id) => db.organization.findUniqueOrThrow({ where: { id }, select: { settings: true } })));
    expect(orgA.settings).toEqual({ sso: { enabled: false, clientId: 'garde' }, legalTexts: { privacy: saved } });
    expect(orgB.settings).toEqual({ sso: { enabled: false, clientId: 'garde' } });

    const events = await db.auditEvent.findMany({ where: { organizationId: organizationIds[0] } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: adminA.id, action: 'legal_text.update', subjectType: 'organization', subjectId: organizationIds[0] });
    expect(events[0].data).toMatchObject({ kind: 'privacy', before: null, after: { length: body.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(JSON.stringify(events[0].data)).not.toContain('Service RH Alpha');

    // Même texte : ni réécriture ni nouvel audit.
    await setLegalText(adminA, 'privacy', body, new Date('2026-10-05T08:00:00.000Z'));
    expect(await db.auditEvent.count({ where: { organizationId: organizationIds[0] } })).toBe(1);
  });

  it('refuse un texte trop long avec un message qui dit quoi faire', async () => {
    await expect(setLegalText(adminA, 'accessibility', 'a'.repeat(LEGAL_TEXT_MAX_LENGTH + 1))).rejects.toMatchObject({ code: 'legal_text_too_long', status: 400, message: expect.stringMatching(/raccourcissez-le/) });
  });

  it('affiche le texte de l’organisation désignée, jamais celui d’une autre', async () => {
    const html = await render(PrivacyPage({ searchParams: params(` ${SLUG_A.toUpperCase()} `) }));
    expect(html).toContain('Organisation Alpha');
    expect(html).toContain('<h2 class="pt-2 text-lg font-semibold tracking-tight">Responsable</h2>');
    expect(html).toContain('<li>pointages</li>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');

    // L'organisation B n'a rien publié : 404, pas le texte de A.
    await expect(PrivacyPage({ searchParams: params(SLUG_B) })).rejects.toMatchObject(NOT_FOUND);
    // Code inconnu, invalide, ou instance à plusieurs organisations sans code.
    await expect(PrivacyPage({ searchParams: params(`${RUN}-inconnu`) })).rejects.toMatchObject(NOT_FOUND);
    await expect(PrivacyPage({ searchParams: Promise.resolve({ espace: [SLUG_A, SLUG_B] }) })).rejects.toMatchObject(NOT_FOUND);
    await expect(PrivacyPage({ searchParams: params() })).rejects.toMatchObject(NOT_FOUND);
    // Le texte d'information n'ouvre pas la page d'accessibilité.
    await expect(AccessibilityPage({ searchParams: params(SLUG_A) })).rejects.toMatchObject(NOT_FOUND);

    await setLegalText(adminB, 'privacy', 'Information Bêta');
    const htmlB = await render(PrivacyPage({ searchParams: params(SLUG_B) }));
    expect(htmlB).toContain('Information Bêta');
    expect(htmlB).toContain('Organisation Bêta');
    expect(htmlB).not.toContain('Service RH Alpha');
  });

  it('propose les liens des seuls textes publiés, en nommant l’organisation', async () => {
    await setLegalText(adminA, 'accessibility', 'Déclaration Alpha');
    expect((await getLegalTextLinksForOrganization(organizationIds[0])).map((link) => link.href))
      .toEqual([`/confidentialite?espace=${SLUG_A}`, `/accessibilite?espace=${SLUG_A}`]);
    expect((await getPublicLegalTextLinks(SLUG_B)).map((link) => link.href)).toEqual([`/confidentialite?espace=${SLUG_B}`]);
    expect(await getPublicLegalTextLinks(undefined)).toEqual([]);
    const html = await render(AccessibilityPage({ searchParams: params(SLUG_A) }));
    expect(html).toContain('Déclaration Alpha');
  });

  it('retire un texte vidé : page de nouveau en 404, retrait audité', async () => {
    auth.requireUser.mockResolvedValue(adminA);
    const { saveLegalTextAction } = await import('@/app/(app)/admin/textes-publics/actions');
    const form = new FormData();
    form.set('kind', 'accessibility');
    form.set('body', '  \n ');
    await expect(saveLegalTextAction({}, form)).resolves.toEqual({ ok: true, removed: true });
    await expect(AccessibilityPage({ searchParams: params(SLUG_A) })).rejects.toMatchObject(NOT_FOUND);
    const removal = await db.auditEvent.findFirstOrThrow({ where: { organizationId: organizationIds[0], action: 'legal_text.remove' } });
    expect(removal.data).toMatchObject({ kind: 'accessibility', after: null, before: { length: 'Déclaration Alpha'.length } });
    // Le texte d'information reste publié.
    expect(await render(PrivacyPage({ searchParams: params(SLUG_A) }))).toContain('Service RH Alpha');
  });

  it('l’action rend les refus dans l’état du formulaire, saisie conservée', async () => {
    auth.requireUser.mockResolvedValue(employeeA);
    const { saveLegalTextAction } = await import('@/app/(app)/admin/textes-publics/actions');
    const form = new FormData();
    form.set('kind', 'privacy');
    form.set('body', 'Brouillon');
    await expect(saveLegalTextAction({}, form)).resolves.toMatchObject({ error: expect.stringMatching(/réservés à l’administration/), values: { kind: 'privacy', body: 'Brouillon' } });
    auth.requireUser.mockResolvedValue(adminA);
    form.set('kind', 'mentions');
    await expect(saveLegalTextAction({}, form)).resolves.toMatchObject({ error: expect.stringMatching(/Rechargez la page/) });
  });

  it('les liens produits ouvrent la page même avec un code d’espace long (relecture R3)', async () => {
    // scripts/bootstrap-prod.ts dérive le code d'espace du nom, sans borne :
    // un nom d'organisme de plus de 64 caractères donnait des liens en 404.
    const slug = `${RUN}-centre-communal-d-action-sociale-de-saint-remy-de-provence`;
    expect(slug.length).toBeGreaterThan(64);
    const organization = await db.organization.create({ data: { slug, name: 'CCAS de Saint-Rémy-de-Provence' } });
    organizationIds.push(organization.id);
    const role = await db.aclRole.create({ data: { organizationId: organization.id, name: 'Administration', permissions: ['user.manage'] } });
    const admin = await db.user.create({ data: { organizationId: organization.id, email: `${RUN}-admin-long@test.local`, firstName: 'Lou', lastName: 'Long' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    await setLegalText(admin, 'privacy', 'Information du CCAS');

    const [link] = await getLegalTextLinksForOrganization(organization.id);
    const espace = new URL(link.href, 'http://tempo.test').searchParams.get('espace') ?? undefined;
    expect(espace).toBe(slug);
    expect(await render(PrivacyPage({ searchParams: params(espace) }))).toContain('Information du CCAS');
    expect((await getPublicLegalTextLinks(espace)).map((item) => item.href)).toEqual([link.href]);
  });

  it('le formulaire public de demande de compte affiche les liens de l’organisation désignée', async () => {
    const { default: AccountRequestPage } = await import('@/app/(public)/demande-compte/page');
    const htmlA = renderToStaticMarkup(createElement('div', null, await AccountRequestPage({ searchParams: Promise.resolve({ espace: SLUG_A }) })));
    expect(htmlA).toContain(`href="/confidentialite?espace=${SLUG_A}"`);
    const htmlUnknown = renderToStaticMarkup(createElement('div', null, await AccountRequestPage({ searchParams: Promise.resolve({ espace: `${RUN}-inconnu` }) })));
    expect(htmlUnknown).not.toContain('/confidentialite');
  });
});
