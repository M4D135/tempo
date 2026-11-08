import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';

// R7 — « Contrat temporaire » renseigné dans la fiche compte : création,
// modification, trace d'audit avant/après, borne d'organisation et export
// personnel de la personne concernée (PostgreSQL réel, deux organisations).

const RUN = `contrat-temp-${randomUUID().slice(0, 8)}`;
const hasDb = !!process.env.DATABASE_URL;

interface Actor { id: string; organizationId: string; isSuperAdmin: boolean; timezone: string }
const actorRef = vi.hoisted(() => ({ current: { id: '', organizationId: '', isSuperAdmin: false, timezone: 'Europe/Paris' } as Actor }));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/server/acl/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/acl/engine')>();
  return { ...actual, requireAllPermissions: vi.fn(async () => actorRef.current) };
});

import { createUserAction, updateUserAction } from '@/app/(app)/admin/actions';
import { exportPersonalData } from '@/server/services/personal-export';

type UserInput = Parameters<typeof updateUserAction>[1];

describe.skipIf(!hasDb)('contrat temporaire dans la fiche compte (PostgreSQL, deux organisations)', () => {
  const orgIds: string[] = [];
  let home: Actor;
  let away: Actor;

  const form = (email: string, overrides: Partial<UserInput> = {}): UserInput => ({
    email,
    firstName: 'Iris',
    lastName: 'Intérim',
    systemRoles: ['EMPLOYEE'],
    ...overrides,
  });
  const as = (actor: Actor) => { actorRef.current = actor; };
  const userByEmail = (email: string) => db.user.findFirstOrThrow({ where: { email } });
  const auditsOf = (subjectId: string, action: string) => db.auditEvent.findMany({
    where: { subjectId, action },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const lastUpdate = async (subjectId: string) => (await auditsOf(subjectId, 'user.update')).at(-1)?.data as Record<string, unknown> | undefined;

  beforeAll(async () => {
    const seed = async (key: string, isSuperAdmin: boolean): Promise<Actor> => {
      const organizationId = (await db.organization.create({ data: { name: `${RUN}-${key}`, slug: `${RUN}-${key}` } })).id;
      orgIds.push(organizationId);
      const admin = await db.user.create({ data: {
        organizationId, email: `${RUN}-${key}-admin@example.invalid`, firstName: 'Admin', lastName: key, role: 'ADMIN', isSuperAdmin,
      } });
      return { id: admin.id, organizationId, isSuperAdmin, timezone: 'Europe/Paris' };
    };
    home = await seed('maison', false);
    // Même un super-administrateur reste borné à son organisation.
    away = await seed('ailleurs', true);
  });

  afterAll(async () => {
    if (orgIds.length === 0) return;
    const where = { organizationId: { in: orgIds } };
    await db.auditEvent.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it('enregistre le statut à la création, dans l’organisation de l’administrateur, et le trace', async () => {
    as(home);
    const email = `${RUN}-creation@example.invalid`;
    // Un identifiant d'organisation glissé dans la saisie ne définit jamais le tenant.
    const result = await createUserAction({ ...form(email, { temporaryContract: true }), organizationId: away.organizationId } as UserInput);
    expect(result).toMatchObject({ ok: true });
    const created = await userByEmail(email);
    expect(created).toMatchObject({ organizationId: home.organizationId, temporaryContract: true });
    const [event] = await auditsOf(created.id, 'user.create');
    expect(event).toMatchObject({ organizationId: home.organizationId, actorId: home.id });
    expect(event.data).toMatchObject({ temporaryContract: true });

    // Case non cochée ou champ absent : contrat non temporaire par défaut.
    const plainEmail = `${RUN}-permanent@example.invalid`;
    expect(await createUserAction(form(plainEmail))).toMatchObject({ ok: true });
    const plain = await userByEmail(plainEmail);
    expect(plain.temporaryContract).toBe(false);
    expect((await auditsOf(plain.id, 'user.create'))[0].data).toMatchObject({ temporaryContract: false });
  });

  it('trace la valeur précédente et la nouvelle, seulement quand le statut change', async () => {
    as(home);
    const email = `${RUN}-modification@example.invalid`;
    expect(await createUserAction(form(email, { temporaryContract: true }))).toMatchObject({ ok: true });
    const target = await userByEmail(email);

    // true → false : l'audit garde l'avant et l'après.
    expect(await updateUserAction(target.id, form(email, { temporaryContract: false }))).toMatchObject({ ok: true });
    expect((await userByEmail(email)).temporaryContract).toBe(false);
    expect((await lastUpdate(target.id))?.temporaryContract).toEqual({ from: true, to: false });

    // Même valeur réenregistrée : aucune trace de changement de contrat.
    expect(await updateUserAction(target.id, form(email, { temporaryContract: false, firstName: 'Iris-Anne' }))).toMatchObject({ ok: true });
    const unchanged = await lastUpdate(target.id);
    expect(unchanged).toBeDefined();
    expect(unchanged).not.toHaveProperty('temporaryContract');
    expect((await userByEmail(email)).temporaryContract).toBe(false);

    // false → true.
    expect(await updateUserAction(target.id, form(email, { temporaryContract: true }))).toMatchObject({ ok: true });
    expect((await userByEmail(email)).temporaryContract).toBe(true);
    expect((await lastUpdate(target.id))?.temporaryContract).toEqual({ from: false, to: true });

    // Champ omis (ancien client) : la valeur est conservée, rien n'est tracé.
    expect(await updateUserAction(target.id, form(email))).toMatchObject({ ok: true });
    expect((await userByEmail(email)).temporaryContract).toBe(true);
    expect(await lastUpdate(target.id)).not.toHaveProperty('temporaryContract');

    const changes = (await auditsOf(target.id, 'user.update'))
      .map((event) => (event.data as Record<string, unknown>).temporaryContract)
      .filter((value) => value !== undefined);
    expect(changes).toEqual([{ from: true, to: false }, { from: false, to: true }]);
  });

  it('refuse de modifier le compte d’une autre organisation, même pour un super-administrateur', async () => {
    as(home);
    const email = `${RUN}-borne@example.invalid`;
    expect(await createUserAction(form(email, { temporaryContract: true }))).toMatchObject({ ok: true });
    const target = await userByEmail(email);
    const auditCount = await db.auditEvent.count({ where: { subjectId: target.id } });

    as(away);
    const refused = await updateUserAction(target.id, form(email, { temporaryContract: false }));
    expect(refused).toEqual({ ok: false, error: 'Utilisateur introuvable dans votre organisation.' });
    expect(await userByEmail(email)).toMatchObject({ organizationId: home.organizationId, temporaryContract: true });
    expect(await db.auditEvent.count({ where: { subjectId: target.id } })).toBe(auditCount);
    expect(await db.auditEvent.count({ where: { organizationId: away.organizationId, subjectId: target.id } })).toBe(0);
  });

  it('restitue le statut et sa signification dans l’export personnel de la personne', async () => {
    as(home);
    const email = `${RUN}-export@example.invalid`;
    expect(await createUserAction(form(email, { temporaryContract: true }))).toMatchObject({ ok: true });
    const person = await userByEmail(email);

    const marked = await exportPersonalData({ id: person.id, organizationId: home.organizationId });
    expect(marked.person.temporaryContract).toBe(true);
    expect(marked.notes.join(' ')).toMatch(/contrat temporaire/i);
    expect(marked.notes.join(' ')).toContain('visible par les responsables et l’administration');

    // Le statut retiré par l'administration disparaît aussi de l'export.
    expect(await updateUserAction(person.id, form(email, { temporaryContract: false }))).toMatchObject({ ok: true });
    const cleared = await exportPersonalData({ id: person.id, organizationId: home.organizationId });
    expect(cleared.person.temporaryContract).toBe(false);

    // L'export reste borné au titulaire et à son organisation.
    await expect(exportPersonalData({ id: person.id, organizationId: away.organizationId })).rejects.toThrow();
  });
});
