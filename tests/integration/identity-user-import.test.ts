// PostgreSQL réel : une collision d’identité ne doit ni détourner son propriétaire
// ni mettre en échec les autres lignes de l’import. Aucun mock du magasin/Prisma.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { SessionUser } from '@/server/auth';
import { createSubject } from '@/server/identity/store';
import { applyUserImport, type ParsedUserImport } from '@/server/services/user-import';
import { useSharedHost } from '../helpers/identity-sandbox';

function rows(emails: string[]): ParsedUserImport {
  return {
    totalRows: emails.length,
    issues: [],
    candidates: emails.map((email, index) => ({
      row: index + 2, email, firstName: 'Compte', lastName: 'Importé',
      role: 'EMPLOYEE', teamName: null, managerEmail: null,
    })),
  };
}

async function fixture() {
  const key = randomUUID();
  const organization = await db.organization.create({
    data: { name: 'Import identité', slug: `identity-import-${key}` },
  });
  const actor = await db.user.create({
    data: {
      organizationId: organization.id, email: `actor-${key}@example.test`,
      firstName: 'Admin', lastName: 'Import', status: 'ACTIVE', isSuperAdmin: true,
    },
  });
  return { key, organizationId: organization.id, actor: actor as SessionUser };
}

describe('import utilisateurs avec autorité partagée', () => {
  let restore: () => void;
  beforeAll(() => { restore = useSharedHost('synthetic-import-read', 'synthetic-import-write'); });
  afterAll(() => { restore(); });

  it('ignore une identité déjà prise et conserve les lignes saines, leurs managers et leur tenant', async () => {
    const { key, organizationId, actor } = await fixture();
    const collision = `collision-${key}@example.test`;
    const healthy = `healthy-${key}@example.test`;
    const second = `second-${key}@example.test`;
    const foreignOrganization = await db.organization.create({
      data: { name: 'Autre organisation', slug: `foreign-import-${key}` },
    });
    const subject = await createSubject({ email: collision, passwordHash: 'synthetic-unchanged-hash' });
    if (subject.kind !== 'created') throw new Error('Fixture identité non créée');
    const foreignUser = await db.user.create({
      data: {
        organizationId: foreignOrganization.id, email: collision,
        firstName: 'Autre', lastName: 'Propriétaire', identitySource: 'shared',
        identitySubjectId: subject.subject.id, passwordHash: 'synthetic-unchanged-hash',
      },
    });
    const originalSubject = await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } });
    const parsed = rows([healthy, collision, second]);
    parsed.candidates[0].managerEmail = collision;
    parsed.candidates[2].managerEmail = healthy;

    const result = await db.$transaction(
      (tx) => applyUserImport(parsed, 'identities.csv', key, actor, tx),
      { isolationLevel: 'Serializable', timeout: 20_000 },
    );

    expect(result).toMatchObject({ applied: true, created: 2, skippedExisting: 1 });
    expect(result.summary).toContain('1 identité(s) déjà prise(s)');
    expect(result.secrets.map((entry) => entry.email)).toEqual([healthy, second]);
    expect(await db.user.findUniqueOrThrow({ where: { id: foreignUser.id } })).toEqual(foreignUser);
    expect(await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).toEqual(originalSubject);
    expect(await db.user.count({ where: { organizationId, email: collision } })).toBe(0);
    const imported = await db.user.findUniqueOrThrow({ where: { email: healthy } });
    const follower = await db.user.findUniqueOrThrow({ where: { email: second } });
    expect(imported).toMatchObject({ organizationId, identitySource: 'shared', managerId: null });
    expect(imported.identitySubjectId).not.toBeNull();
    expect(follower).toMatchObject({ organizationId, managerId: imported.id });
    for (const user of [imported, follower]) {
      expect(await db.identitySubject.findUniqueOrThrow({ where: { id: user.identitySubjectId! } }))
        .toMatchObject({ email: user.email, status: 'ACTIVE' });
      expect(user.role).toBe('EMPLOYEE');
    }
    const job = await db.importJob.findFirstOrThrow({ where: { organizationId, fileHash: key } });
    expect(await db.auditEvent.findFirstOrThrow({ where: { subjectId: job.id, action: 'user.import_apply' } }))
      .toMatchObject({ organizationId, actorId: actor.id });
    const replay = await db.$transaction((tx) => applyUserImport(parsed, 'identities.csv', key, actor, tx));
    expect(replay).toMatchObject({ alreadyApplied: true, created: 0, secrets: [] });
  });

  it('annule ensemble utilisateurs, sujets et journal lorsque la transaction appelante échoue', async () => {
    const { key, organizationId, actor } = await fixture();
    const email = `rollback-${key}@example.test`;
    const parsed = rows([email]);
    await expect(db.$transaction(async (tx) => {
      const result = await applyUserImport(parsed, 'rollback.csv', key, actor, tx);
      expect(result.created).toBe(1);
      throw new Error('synthetic failure after import');
    }, { timeout: 20_000 })).rejects.toThrow('synthetic failure after import');
    expect(await db.user.count({ where: { email } })).toBe(0);
    expect(await db.identitySubject.count({ where: { email } })).toBe(0);
    expect(await db.importJob.count({ where: { organizationId, fileHash: key } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'user.import_apply' } })).toBe(0);
  });

  it('deux créations concurrentes rendent un seul succès sans avorter la transaction perdante', async () => {
    const email = `concurrent-${randomUUID()}@example.test`;
    const attempt = () => db.$transaction(async (tx) => {
      const result = await createSubject({ email, passwordHash: 'synthetic-concurrent-hash' }, tx);
      const alive = await tx.$queryRaw<Array<{ alive: number }>>`SELECT 1::integer AS alive`;
      expect(alive).toEqual([{ alive: 1 }]);
      return result.kind;
    });
    expect((await Promise.all([attempt(), attempt()])).sort()).toEqual(['conflict', 'created']);
    expect(await db.identitySubject.count({ where: { email } })).toBe(1);
  });
});
