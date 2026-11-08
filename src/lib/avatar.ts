// Prépare les props du composant Avatar depuis un utilisateur.


interface AvatarSource {
  id: string;
  firstName: string;
  lastName: string;
  displayName?: string | null;
  avatarEmoji?: string | null;
  avatarColor?: string | null;
  avatarImage?: string | null;
  avatarZoom?: number | null;
  avatarOffsetX?: number | null;
  avatarOffsetY?: number | null;
}

export function avatarPropsFor(user: AvatarSource): {
  name: string;
  emoji: string | null;
  color: string | undefined;
  imageUrl: string | null;
  zoom: number;
  offsetX: number;
  offsetY: number;
} {
  return {
    name: user.displayName ?? `${user.firstName} ${user.lastName}`,
    emoji: user.avatarEmoji ?? null,
    color: user.avatarColor ?? undefined,
    imageUrl: user.avatarImage ? `/avatars/${user.id}` : null,
    zoom: user.avatarZoom ?? 1,
    offsetX: user.avatarOffsetX ?? 0,
    offsetY: user.avatarOffsetY ?? 0,
  };
}
