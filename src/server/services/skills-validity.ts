import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { addDays, todayISO } from '@/lib/dates';
import { parseSkillValidity, skillHasPresentOrFutureValidity, type SkillValidityPeriod } from '@/server/domain/skills-validity';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { withSerializable } from './transactions';
import { lockFeatureConfiguration } from './feature-configuration';

type Actor = Pick<SafeUser, 'id' | 'organizationId' | 'timezone'>;
type Tx = Prisma.TransactionClient;
const jsonValidity = (value: SkillValidityPeriod[] | null) => value === null ? Prisma.DbNull : JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

async function requireSkillManager(actor: Actor, tx: Tx) {
  const [user, permissions] = await Promise.all([
    tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } }),
    getFreshEffectivePermissions(actor.id),
  ]);
  if (!user || !permissions?.has('skill.manage')) throw forbidden('Votre compte ne permet plus de gérer les compétences.');
}
async function lockUsers(tx: Tx, actor: Actor, ids: string[]) {
  await lockFeatureConfiguration(tx, actor.organizationId);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "User" WHERE "organizationId" = ${actor.organizationId} AND id IN (${Prisma.join([...new Set([actor.id, ...ids])].sort())}) ORDER BY id FOR UPDATE`);
  await requireSkillManager(actor, tx);
}

async function changeValidity(tx: Tx, actor: Actor, row: { userId: string; skillId: string; version: number; validity: Prisma.JsonValue | null }, periods: SkillValidityPeriod[] | null) {
  // Capture aussi l'état historique sans borne avant le tout premier changement.
  await tx.userSkillRevision.createMany({ data: [{ organizationId: actor.organizationId, userId: row.userId, skillId: row.skillId, version: row.version,
    validity: row.validity === null ? Prisma.DbNull : row.validity as Prisma.InputJsonValue, changedById: actor.id }], skipDuplicates: true });
  const updated = await tx.userSkill.updateMany({ where: { userId: row.userId, skillId: row.skillId, version: row.version }, data: { validity: jsonValidity(periods), version: { increment: 1 } } });
  if (!updated.count) throw conflict('stale_skill_validity', 'Cette qualification a changé. Rechargez ses dates avant de modifier.');
  await tx.userSkillRevision.create({ data: { organizationId: actor.organizationId, userId: row.userId, skillId: row.skillId, version: row.version + 1, validity: jsonValidity(periods), changedById: actor.id } });
  await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'skill.validity_changed', subjectType: 'Skill', subjectId: row.skillId,
    data: { userId: row.userId, version: row.version + 1, periodCount: periods?.length ?? null } }, tx);
}

export async function updateSkillValidity(actor: Actor, input: { userId: string; skillId: string; expectedVersion: number; validity: unknown }) {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) throw conflict('stale_skill_validity', 'Rechargez cette qualification.');
  let periods: SkillValidityPeriod[] | null;
  try { periods = parseSkillValidity(input.validity); } catch (error) { throw new DomainError('invalid_skill_validity', error instanceof Error ? error.message : 'Dates invalides.'); }
  return withSerializable(async (tx) => {
    await lockUsers(tx, actor, [input.userId]);
    const row = await tx.userSkill.findFirst({ where: { userId: input.userId, skillId: input.skillId,
      user: { organizationId: actor.organizationId, deletedAt: null }, skill: { organizationId: actor.organizationId } } });
    if (!row) throw notFound('Qualification');
    if (row.version !== input.expectedVersion) throw conflict('stale_skill_validity', 'Cette qualification a changé. Rechargez ses dates avant de modifier.');
    await changeValidity(tx, actor, row, periods);
    return { version: row.version + 1 };
  });
}

export async function saveSkillDefinition(actor: Actor, skillId: string | null, input: { name: string; description?: string; criticality: number; minimumAvailable: number; mode: 'OFF' | 'WARN' | 'BLOCK'; active: boolean; holderIds: string[] }) {
  const holderIds = [...new Set(input.holderIds)];
  if (holderIds.length > 1000) throw new DomainError('too_many_holders', 'Une compétence accepte au maximum 1 000 détenteurs.');
  return withSerializable(async (tx) => {
    const current = skillId ? await tx.skill.findFirst({ where: { id: skillId, organizationId: actor.organizationId }, include: { holders: true } }) : null;
    if (skillId && !current) throw notFound('Compétence');
    await lockUsers(tx, actor, [...holderIds, ...(current?.holders.map((holder) => holder.userId) ?? [])]);
    if (holderIds.length !== await tx.user.count({ where: { id: { in: holderIds }, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null } })) throw forbidden('Un détenteur est introuvable ou inactif dans votre organisation.');
    const data = { name: input.name, description: input.description || null, criticality: input.criticality, minimumAvailable: input.minimumAvailable, mode: input.mode, active: input.active };
    const skill = current ? await tx.skill.update({ where: { id: current.id }, data }) : await tx.skill.create({ data: { ...data, organizationId: actor.organizationId } });
    const today = todayISO(actor.timezone);
    for (const userId of holderIds) {
      const existing = current?.holders.find((holder) => holder.userId === userId);
      if (existing) {
        if (!skillHasPresentOrFutureValidity(existing.validity, today)) await changeValidity(tx, actor, existing, [...(parseSkillValidity(existing.validity) ?? []), { startsOn: today, endsOn: null }]);
        continue;
      }
      // Une attribution faite aujourd’hui ne qualifie pas rétroactivement un
      // ancien service. Seules les lignes historiques NULL restent sans borne.
      const initialValidity = jsonValidity([{ startsOn: today, endsOn: null }]);
      await tx.userSkill.create({ data: { userId, skillId: skill.id, validity: initialValidity } });
      await tx.userSkillRevision.create({ data: { organizationId: actor.organizationId, userId, skillId: skill.id, version: 1, validity: initialValidity, changedById: actor.id } });
    }
    // Retirer un détenteur clôture sa validité à hier, sans effacer sa qualification
    // ni les périodes révolues. Une échéance explicite peut ensuite être corrigée.
    const yesterday = addDays(today, -1);
    // Constat G11 : l'écran ne propose que les comptes actifs. Un détenteur
    // désactivé ou supprimé n'a pas été décoché ; sa qualification reste.
    const activeHolders = new Set((await tx.user.findMany({ where: { id: { in: current?.holders.map((holder) => holder.userId) ?? [] }, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } })).map((user) => user.id));
    for (const holder of current?.holders ?? []) {
      if (holderIds.includes(holder.userId) || !activeHolders.has(holder.userId)) continue;
      const previous = parseSkillValidity(holder.validity) ?? [{ startsOn: null, endsOn: null }];
      const ended = previous.filter((period) => !period.startsOn || period.startsOn <= yesterday).map((period) => ({ ...period, endsOn: !period.endsOn || period.endsOn > yesterday ? yesterday : period.endsOn }));
      if (JSON.stringify(ended) !== JSON.stringify(previous)) await changeValidity(tx, actor, holder, ended);
    }
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: skillId ? 'skill.update' : 'skill.create', subjectType: 'skill', subjectId: skill.id,
      data: { name: input.name, holders: holderIds.length } }, tx);
    return skill;
  });
}
