// Rechargement du catalogue légal : crée ce qui manque, relève un plafond
// enregistré sous la durée légale, ne baisse jamais un plafond plus généreux.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { loadFamilyLeaveCatalog } from '@/server/services/family-leave-catalog';

const RUN = `family-catalog-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('rechargement du catalogue des congés familiaux', () => {
  let organizationId = '';
  let actor = { id: '', organizationId: '' };

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    const role = await db.aclRole.create({ data: { organizationId, name: 'Types', permissions: ['type.manage', 'policy.manage'] } });
    const admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Admin', lastName: 'Types' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    actor = { id: admin.id, organizationId };
    // État d'une organisation qui a chargé l'ancien catalogue (7 j) et élargi un autre type.
    for (const [code, max] of [['FAM-HAND', 7], ['FAM-MAR', 20]] as const) {
      const type = await db.leaveType.create({ data: { organizationId, code, label: code, requiresBalance: false } });
      await db.leavePolicy.create({ data: { leaveTypeId: type.id, name: code, balanceRequired: false, maximumConsecutiveDays: max } });
    }
  });

  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.leavePolicy.deleteMany({ where: { leaveType: { organizationId } } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  const maxOf = async (code: string) => Number((await db.leavePolicy.findFirstOrThrow({ where: { leaveType: { organizationId, code } } })).maximumConsecutiveDays);

  it('relève le plafond sous la valeur légale, crée le reste, et le dit', async () => {
    const result = await loadFamilyLeaveCatalog(actor);
    expect(result.raised).toEqual([{ code: 'FAM-HAND', from: 7, to: 10 }]);
    expect(result.skipped.sort()).toEqual(['FAM-HAND', 'FAM-MAR']);
    expect(result.created).toContain('FAM-DEUIL-CONGE');
    expect(await maxOf('FAM-HAND')).toBe(10);
    expect(await maxOf('FAM-MAR')).toBe(20);
    expect(await maxOf('FAM-DEUIL-ENF')).toBe(14);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'family_leave_catalog.load' } });
    expect(audit.data).toMatchObject({ raised: [{ code: 'FAM-HAND', from: 7, to: 10 }], verifiedOn: '2026-10-03' });
  });

  it('un second rechargement ne change plus rien', async () => {
    const result = await loadFamilyLeaveCatalog(actor);
    expect(result).toMatchObject({ created: [], raised: [] });
  });
});
