import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Palette } from 'lucide-react';
import { db } from '@/server/db';
import { Card, PageHeader, Pill } from '@/components/ui';
import { todayISO } from '@/lib/dates';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';
import { storageDateToCivil } from '@/server/services/team-scope';
import {
  MembershipManager,
  type TeamMemberCandidate,
} from './membership-manager';
import { TeamAvatar } from '@/components/team-avatar';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Membres de l’équipe' };

export default async function AdminTeamMembersPage({
  params,
}: {
  params: Promise<{ teamId: string }>;
}) {
  const admin = await requirePagePermission('team.manage');
  const { teamId } = await params;
  const team = await db.team.findFirst({
    where: {
      id: teamId,
      organizationId: admin.organizationId,
    },
    select: {
      id: true,
      name: true,
      color: true,
      active: true,
      avatarKind: true,
      avatarValue: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
    },
  });
  if (!team) notFound();

  const users = await db.user.findMany({
    where: { organizationId: admin.organizationId },
    orderBy: [
      { status: 'asc' },
      { firstName: 'asc' },
      { lastName: 'asc' },
    ],
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      displayName: true,
      status: true,
      primaryTeamId: true,
      primaryTeam: { select: { name: true } },
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
      memberships: {
        where: {
          teamId: team.id,
          team: { organizationId: admin.organizationId },
        },
        select: {
          startDate: true,
          endDate: true,
        },
      },
    },
  });

  const serialized: TeamMemberCandidate[] = users.map((user) => {
    const membership = user.memberships[0] ?? null;
    return {
      id: user.id,
      name: user.displayName ?? `${user.firstName} ${user.lastName}`,
      email: user.email,
      status: user.status,
      kind: user.primaryTeamId === team.id
        ? 'PRIMARY'
        : membership
          ? 'SECONDARY'
          : 'NONE',
      primaryTeamName: user.primaryTeam?.name ?? null,
      startDate: storageDateToCivil(membership?.startDate ?? null),
      endDate: storageDateToCivil(membership?.endDate ?? null),
      avatarEmoji: user.avatarEmoji,
      avatarColor: user.avatarColor,
      hasImage: !!user.avatarImage,
      avatarZoom: user.avatarZoom,
      avatarOffsetX: user.avatarOffsetX,
      avatarOffsetY: user.avatarOffsetY,
    };
  });

  const today = todayISO(admin.timezone);
  const currentMembers = serialized.filter((member) => (
    member.status === 'ACTIVE'
    && (
      member.kind === 'PRIMARY'
      || (
        member.kind === 'SECONDARY'
        && teamMembershipOverlaps(
          { startDate: member.startDate, endDate: member.endDate },
          { start: today, end: today },
        )
      )
    )
  )).length;
  const futureOrPast = serialized.filter((member) => (
    member.kind === 'SECONDARY'
    && !teamMembershipOverlaps(
      { startDate: member.startDate, endDate: member.endDate },
      { start: today, end: today },
    )
  )).length;

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin/equipes"
        backLabel="Équipes"
        title={`Membres · ${team.name}`}
        subtitle="Gérez l’équipe principale et les participations secondaires sans compter deux fois une même personne."
      />

      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <TeamAvatar
            teamId={team.id}
            name={team.name}
            color={team.color}
            kind={team.avatarKind}
            value={team.avatarValue}
            zoom={team.avatarZoom}
            offsetX={team.avatarOffsetX}
            offsetY={team.avatarOffsetY}
            size="lg"
          />
          <div>
            <p className="font-semibold text-fg">
              {currentMembers} membre{currentMembers > 1 ? 's' : ''} aujourd’hui
            </p>
            <p className="text-xs text-muted">
              Effectif unique : principaux + secondaires actifs.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href={`/admin/equipes/${team.id}/avatar`}
            className="press inline-flex h-9 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-fg hover:border-primary/40"
          >
            <Palette className="h-4 w-4 text-primary-ink" aria-hidden />
            Avatar de l’équipe
          </Link>
          {!team.active && <Pill tone="neutral">Équipe inactive</Pill>}
          {futureOrPast > 0 && (
            <Pill tone="neutral">
              {futureOrPast} rattachement{futureOrPast > 1 ? 's' : ''} hors période
            </Pill>
          )}
        </div>
      </Card>

      <MembershipManager teamId={team.id} teamName={team.name} members={serialized} />
    </div>
  );
}
