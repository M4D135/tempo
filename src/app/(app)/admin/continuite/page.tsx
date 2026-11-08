import type { Metadata } from 'next';
import { ShieldCheck } from 'lucide-react';
import { EmptyState, PageHeader } from '@/components/ui';
import { db } from '@/server/db';
import {
  ContinuityRuleManager,
  type AssignedContinuityTeam,
} from './continuity-rule-manager';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Continuité d’activité' };

export default async function ContinuityRulesPage() {
  const actor = await requirePagePermission('coverage.rule.manage.assigned');
  const teams = await db.team.findMany({
    where: {
      organizationId: actor.organizationId,
      active: true,
      OR: [
        { managerId: actor.id },
        { ruleEditors: { some: { userId: actor.id } } },
      ],
    },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      color: true,
      avatarKind: true,
      avatarValue: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
      managerId: true,
      coverageThresholdType: true,
      minimumAvailable: true,
      minimumAvailablePercent: true,
      coverageMode: true,
      ruleEditors: {
        where: { userId: actor.id },
        select: { role: true },
      },
    },
  });

  const serialized: AssignedContinuityTeam[] = teams.map((team) => ({
    id: team.id,
    name: team.name,
    color: team.color,
    avatarKind: team.avatarKind,
    avatarValue: team.avatarValue,
    avatarZoom: team.avatarZoom,
    avatarOffsetX: team.avatarOffsetX,
    avatarOffsetY: team.avatarOffsetY,
    responsibility: team.managerId === actor.id
      ? 'Responsable'
      : team.ruleEditors[0]?.role === 'OWNER'
        ? 'Référent'
        : 'Suppléant',
    coverageThresholdType: team.coverageThresholdType,
    minimumAvailable: team.minimumAvailable,
    minimumAvailablePercent: team.minimumAvailablePercent,
    coverageMode: team.coverageMode,
  }));

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Continuité d’activité"
        subtitle="Réglez les seuils des activités dont vous êtes responsable ou suppléant."
      />

      {serialized.length > 0 ? (
        <ContinuityRuleManager teams={serialized} />
      ) : (
        <EmptyState
          icon={<ShieldCheck className="h-6 w-6 text-faint" aria-hidden />}
          title="Aucune activité assignée"
          description="Un administrateur peut vous désigner responsable ou suppléant d’une activité."
        />
      )}
    </div>
  );
}
