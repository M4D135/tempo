'use client';

import dynamic from 'next/dynamic';
import type { AvatarFraming, AvatarStudioResult } from '@/components/avatar-studio';

// Divers F §11 : l'atelier (catalogue Unicode complet, plus de 500 Ko de
// source) se charge après l'affichage du profil, pas dans son paquet initial.
const AvatarStudio = dynamic(() => import('@/components/avatar-studio').then((module) => module.AvatarStudio), {
  ssr: false,
  loading: () => <p className="text-sm text-muted">Chargement de l’atelier d’avatar…</p>,
});
import {
  clearAvatarAction,
  setEmojiAvatarAction,
  updateAvatarFramingAction,
  uploadAvatarAction,
} from './avatar-actions';

export type AvatarPickerProps = {
  name: string;
  currentEmoji: string | null;
  currentColor: string | null;
  hasImage: boolean;
  imageUrl: string | null;
  currentZoom?: number;
  currentOffsetX?: number;
  currentOffsetY?: number;
  saveFramingAction?: (
    framing: AvatarFraming & { color: string },
  ) => Promise<AvatarStudioResult>;
};

/** Adaptateur profil : le studio commun reste indépendant du modèle User. */
export function AvatarPicker({
  saveFramingAction,
  ...props
}: AvatarPickerProps) {
  return (
    <AvatarStudio
      {...props}
      setEmojiAction={setEmojiAvatarAction}
      uploadImageAction={uploadAvatarAction}
      clearAvatarAction={clearAvatarAction}
      saveFramingAction={(input) => (
        saveFramingAction
          ? saveFramingAction(input)
          : updateAvatarFramingAction(input)
      )}
    />
  );
}
