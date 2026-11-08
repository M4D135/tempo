import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AvatarStudio } from '@/components/avatar-studio';
import { Card, PageHeader, Pill } from '@/components/ui';
import { requirePageUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { getManageableTeamAvatar } from '@/server/services/team-avatars';
import {
  resetTeamAvatarAction,
  setTeamEmojiAvatarAction,
  updateTeamAvatarFramingAction,
  uploadTeamAvatarAction,
} from './avatar-actions';

export const metadata: Metadata = { title: 'Avatar de l’équipe' };

export default async function TeamAvatarPage({
  params,
}: {
  params: Promise<{ teamId: string }>;
}) {
  const actor = await requirePageUser();
  const { teamId } = await params;
  let team;
  try {
    team = await getManageableTeamAvatar(actor, teamId);
  } catch (error) {
    if (error instanceof DomainError) notFound();
    throw error;
  }
  const managesAllTeams = await checkPermission(actor.id, 'team.manage');

  return (
    <div className="space-y-5">
      <PageHeader
        backHref={managesAllTeams ? `/admin/equipes/${team.id}` : '/admin/continuite'}
        backLabel={managesAllTeams ? `Équipe ${team.name}` : 'Continuité d’activité'}
        title={`Avatar · ${team.name}`}
        subtitle="Un repère commun, visible dans les vues d’équipe. Emoji, image et cadrage restent modifiables."
        actions={!team.active ? <Pill tone="neutral">Équipe inactive</Pill> : undefined}
      />

      <Card className="p-4 sm:p-6">
        <AvatarStudio
          name={team.name}
          currentEmoji={team.avatarKind === 'EMOJI' ? team.avatarValue : null}
          currentColor={team.color}
          hasImage={team.avatarKind === 'IMAGE' && !!team.avatarValue}
          imageUrl={
            team.avatarKind === 'IMAGE' && team.avatarValue
              ? `/team-avatars/${team.id}`
              : null
          }
          currentZoom={team.avatarZoom}
          currentOffsetX={team.avatarOffsetX}
          currentOffsetY={team.avatarOffsetY}
          setEmojiAction={setTeamEmojiAvatarAction.bind(null, team.id)}
          uploadImageAction={uploadTeamAvatarAction.bind(null, team.id)}
          saveFramingAction={updateTeamAvatarFramingAction.bind(null, team.id)}
          clearAvatarAction={resetTeamAvatarAction.bind(null, team.id)}
          clearLabel="Réattribuer un emoji"
        />
      </Card>

      <p className="px-1 text-xs leading-relaxed text-faint">
        Les images sont privées à l’organisation et servies sans cache persistant.
        Le fichier original est conservé pour préserver les GIF et WebP animés.
      </p>
    </div>
  );
}
