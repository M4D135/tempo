// Icône d'application dessinée à partir du logo Tempo, pour ImageResponse
// (Satori) : styles en ligne, sans texte, donc sans police ni image extérieure.
import { TEMPO_LOGO_COLORS, TempoLogo } from '@/components/logo';

export type AppIconArtworkVariant = 'any' | 'maskable' | 'apple';

// « any » : le logo seul, coins transparents. Les variantes à fond plein
// reprennent le dégradé du logo sur toute la surface : Android découpe
// l'icône adaptative dans sa zone sûre (cercle de 80 %) et iOS remplit la
// transparence en noir puis arrondit lui-même les angles.
const ARTWORK: Record<AppIconArtworkVariant, { fullBleed: boolean; logoScale: number }> = {
  any: { fullBleed: false, logoScale: 1 },
  maskable: { fullBleed: true, logoScale: 0.72 },
  apple: { fullBleed: true, logoScale: 0.86 },
};

export function AppIconArtwork({ size, variant }: { size: number; variant: AppIconArtworkVariant }) {
  const { fullBleed, logoScale } = ARTWORK[variant];
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: fullBleed
          ? `linear-gradient(135deg, ${TEMPO_LOGO_COLORS.from}, ${TEMPO_LOGO_COLORS.to})`
          : 'transparent',
      }}
    >
      <TempoLogo size={Math.round(size * logoScale)} />
    </div>
  );
}
