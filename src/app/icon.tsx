import { ImageResponse } from 'next/og';
import { AppIconArtwork } from '@/components/app-icon';
import { APP_ICONS, appIconById } from '@/lib/app-identity';

// Lot 18 : icônes du manifeste (/icon/192, /icon/512, /icon/maskable),
// dessinées à partir du logo. Les liens d'icône de l'onglet restent ceux de
// `metadata.icons` (src/app/layout.tsx).
export function generateImageMetadata() {
  return APP_ICONS.map((icon) => ({
    id: icon.id,
    size: { width: icon.size, height: icon.size },
    contentType: 'image/png',
  }));
}

export default async function Icon({ id }: { id: Promise<string | number> }) {
  const icon = appIconById(String(await id));
  if (!icon) return new Response('Icône inconnue.', { status: 404 });
  return new ImageResponse(
    <AppIconArtwork size={icon.size} variant={icon.purpose === 'maskable' ? 'maskable' : 'any'} />,
    { width: icon.size, height: icon.size },
  );
}
