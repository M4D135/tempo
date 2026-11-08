import { Avatar, type AvatarProps, cn } from '@/components/ui';

export type TeamAvatarProps = {
  teamId: string;
  name: string;
  color: string;
  kind: 'EMOJI' | 'IMAGE';
  value: string | null;
  zoom?: number;
  offsetX?: number;
  offsetY?: number;
  size?: AvatarProps['size'];
  className?: string;
};

/** Rendu stable de l’identité d’une équipe, utilisable dans toute vue Tempo. */
export function TeamAvatar({
  teamId,
  name,
  color,
  kind,
  value,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
  size = 'md',
  className,
}: TeamAvatarProps) {
  return (
    <Avatar
      name={name}
      color={color}
      emoji={kind === 'EMOJI' ? value : null}
      imageUrl={kind === 'IMAGE' && value ? `/team-avatars/${teamId}` : null}
      zoom={zoom}
      offsetX={offsetX}
      offsetY={offsetY}
      size={size}
      className={cn('team-avatar', className)}
    />
  );
}
