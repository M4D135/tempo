import { Avatar, Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { db } from '@/server/db';
import { SkillManager } from './skill-manager';
import { SkillValidityManager } from './validity-manager';
import { parseSkillValidity, skillHasPresentOrFutureValidity } from '@/server/domain/skills-validity';
import { todayISO } from '@/lib/dates';

import type { Metadata } from 'next';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Compétences' };

export default async function SkillsPage() {
  const admin = await requirePagePermission('skill.manage');

  const [skills, users] = await Promise.all([
    db.skill.findMany({
      where: { organizationId: admin.organizationId },
      include: {
        holders: {
          where: { user: { organizationId: admin.organizationId } },
          include: { user: { select: { id: true, firstName: true, lastName: true, displayName: true, status: true, deletedAt: true } } },
        },
        validityRevisions: { where: { organizationId: admin.organizationId, user: { organizationId: admin.organizationId } }, orderBy: { version: 'desc' },
          include: { changedBy: { select: { firstName: true, lastName: true, displayName: true } } } },
      },
      orderBy: { name: 'asc' },
    }),
    db.user.findMany({
      where: { organizationId: admin.organizationId, status: 'ACTIVE' },
      orderBy: { firstName: 'asc' },
      select: { id: true, firstName: true, lastName: true, displayName: true },
    }),
  ]);
  const userOptions = users.map((u) => ({
    id: u.id,
    name: u.displayName ?? `${u.firstName} ${u.lastName}`,
  }));

  const serializedSkills = skills.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description ?? '',
    criticality: s.criticality,
    minimumAvailable: Number(s.minimumAvailable),
    mode: s.mode,
    active: s.active,
    holderIds: s.holders.filter((h) => h.user.status === 'ACTIVE' && !h.user.deletedAt && skillHasPresentOrFutureValidity(h.validity, todayISO(admin.timezone))).map((h) => h.userId),
    holders: s.holders.map((h) => ({
      id: h.user.id,
      name: `${h.user.firstName} ${h.user.lastName}`,
    })),
  }));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Compétences"
        subtitle="Gérez les compétences critiques et leurs détenteurs."
      />
      <SkillManager skills={serializedSkills} users={userOptions} />
      <SkillValidityManager timeZone={admin.timezone} today={todayISO(admin.timezone)} rows={skills.flatMap((skill) => skill.holders.map((holder) => ({
        userId: holder.userId, skillId: skill.id, name: holder.user.displayName ?? `${holder.user.firstName} ${holder.user.lastName}`, skillName: skill.name,
        active: skill.active && holder.user.status === 'ACTIVE' && !holder.user.deletedAt, version: holder.version, validity: parseSkillValidity(holder.validity),
        history: skill.validityRevisions.filter((revision) => revision.userId === holder.userId).map((revision) => ({ version: revision.version, validity: parseSkillValidity(revision.validity), changedAt: revision.createdAt.toISOString(), changedBy: revision.changedBy.displayName ?? `${revision.changedBy.firstName} ${revision.changedBy.lastName}` })),
      })))} />
      {serializedSkills.length === 0 && (
        <Card>
          <EmptyState
            title="Aucune compétence"
            description="Ajoutez vos premières compétences critiques ci-dessus (PostgreSQL, Kubernetes, astreinte…)."
          />
        </Card>
      )}
      <div className="grid gap-4">
        {serializedSkills.map((skill) => (
          <Card key={skill.id} padded className="flex flex-col gap-3">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <h3 className="text-lg font-semibold text-fg">{skill.name}</h3>
                {!skill.active && <Pill tone="neutral">Inactive</Pill>}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm text-faint">Criticité :</span>
                <div className="flex items-center gap-1 text-warning">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <span key={i} className={i < skill.criticality ? 'text-warning' : 'text-faint'}>
                      ●
                    </span>
                  ))}
                </div>
              </div>
            </div>
            {skill.description && <p className="text-sm text-muted">{skill.description}</p>}
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <div className="flex items-center gap-2">
                <span className="text-faint">Minimum disponible :</span>
                <span className="tabular text-fg">{skill.minimumAvailable}</span>
              </div>
              <div className="h-4 w-px bg-line" />
              <div className="flex items-center gap-2">
                <span className="text-faint">Couverture :</span>
                <Pill
                  tone={skill.mode === 'BLOCK' ? 'danger' : skill.mode === 'WARN' ? 'warning' : 'neutral'}
                >
                  {skill.mode === 'BLOCK' ? 'Bloquer' :
                   skill.mode === 'WARN' ? 'Avertir' : 'Désactivé'}
                </Pill>
              </div>
            </div>
            {skill.holders.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <span className="text-sm text-faint">Détenteurs :</span>
                {skill.holders.slice(0, 5).map((holder) => (
                  <Avatar key={holder.id} name={holder.name} size="sm" />
                ))}
                {skill.holders.length > 5 && (
                  <span className="text-sm text-faint">+{skill.holders.length - 5}</span>
                )}
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
