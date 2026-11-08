import { ImageResponse } from 'next/og';
import { AppIconArtwork } from '@/components/app-icon';
import { APPLE_ICON_SIZE } from '@/lib/app-identity';

// Lot 18 : icône d'écran d'accueil iOS (fond plein, angles arrondis par iOS).
export const size = { width: APPLE_ICON_SIZE, height: APPLE_ICON_SIZE };
export const contentType = 'image/png';

export default function AppleIcon() {
  return new ImageResponse(<AppIconArtwork size={APPLE_ICON_SIZE} variant="apple" />, size);
}
