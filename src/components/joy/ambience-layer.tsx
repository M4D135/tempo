// Couche d’ambiance de l’accueil : un halo coloré, statique et strictement
// borné au haut de la surface. Le moteur de dates et les palettes restent
// utiles, mais aucun emoji n’est injecté derrière les textes ou les cartes.
// Composant serveur, purement décoratif et sans JavaScript côté navigateur.

import {
  CloudSun,
  Crown,
  Flag,
  Flower2,
  Heart,
  Leaf,
  Music2,
  PartyPopper,
  Pencil,
  Snowflake,
  Sparkles,
  Sun,
  TreePine,
} from 'lucide-react';
import { cn } from '@/components/ui';
import type { AmbienceMoment } from '@/lib/ambience';

type AmbienceSurface = 'page' | 'preview';

const momentIconProps = {
  className: 'ambience-badge__icon',
  strokeWidth: 2.35,
} as const;

function MomentBadgeIcon({ moment }: { moment: AmbienceMoment }) {
  switch (moment.id) {
    case 'new-year': return <PartyPopper {...momentIconProps} />;
    case 'easter':
    case 'may-day':
    case 'school-spring':
    case 'spring': return <Flower2 {...momentIconProps} />;
    case 'ascension': return <CloudSun {...momentIconProps} />;
    case 'national':
    case 'victory':
    case 'armistice': return <Flag {...momentIconProps} />;
    case 'christmas': return <TreePine {...momentIconProps} />;
    case 'toussaint':
    case 'school-autumn':
    case 'autumn': return <Leaf {...momentIconProps} />;
    case 'epiphany': return <Crown {...momentIconProps} />;
    case 'valentine': return <Heart {...momentIconProps} />;
    case 'music': return <Music2 {...momentIconProps} />;
    case 'back-to-school': return <Pencil {...momentIconProps} />;
    case 'school-winter':
    case 'winter': return <Snowflake {...momentIconProps} />;
    case 'school-summer':
    case 'summer': return <Sun {...momentIconProps} />;
    default:
      return moment.kind === 'holiday-festive'
        ? <PartyPopper {...momentIconProps} />
        : <Sparkles {...momentIconProps} />;
  }
}

/**
 * Repère compact et lisible du moment du jour. À l'inverse de l'ancien champ
 * d'emojis, cette pastille occupe toujours la même place dans l'en-tête et
 * s'appuie sur des pictogrammes vectoriels au dessin homogène.
 */
export function AmbienceBadge({
  moment,
  className,
}: {
  moment: AmbienceMoment;
  className?: string;
}) {
  const style = {
    '--ambience-badge-accent': moment.palette.accent,
  } as React.CSSProperties;

  return (
    <span
      className={cn('ambience-badge', className)}
      data-ambience-badge={moment.id}
      style={style}
    >
      <span className="ambience-badge__mark" aria-hidden>
        <MomentBadgeIcon moment={moment} />
      </span>
      <span>{moment.label}</span>
    </span>
  );
}

export function AmbienceLayer({
  moment,
  density = 'normal',
  surface = 'page',
  className,
}: {
  moment: AmbienceMoment;
  density?: 'normal' | 'subtle';
  surface?: AmbienceSurface;
  className?: string;
}) {
  const kindStrength = moment.kind === 'holiday-solemn'
    ? 0.42
    : moment.kind === 'season'
      ? 0.68
      : 0.78;
  const strength = kindStrength * (density === 'subtle' ? 0.58 : 1);
  const style = {
    '--ambience-accent': moment.palette.accent,
    '--ambience-strength': strength.toFixed(2),
    '--ambience-halo-opacity': (strength * 0.72).toFixed(2),
    '--ambience-arc-opacity': (strength * 0.48).toFixed(2),
  } as React.CSSProperties;

  return (
    <div
      aria-hidden
      className={cn(
        'ambience pointer-events-none select-none absolute inset-x-0 overflow-hidden',
        className,
      )}
      data-ambience={moment.id}
      data-ambience-density={density}
      data-ambience-kind={moment.kind}
      data-ambience-surface={surface}
      style={style}
    >
      <div
        className="ambience__wash"
        style={{
          backgroundImage:
            `radial-gradient(34rem 15rem at 8% 0%, ${moment.palette.wash[0]}, transparent 72%),`
            + ` radial-gradient(38rem 17rem at 92% 0%, ${moment.palette.wash[1]}, transparent 74%)`,
        }}
      />
      <div className="ambience__halo ambience__halo--start" />
      <div className="ambience__halo ambience__halo--end" />
      <div className="ambience__arc ambience__arc--start" />
      <div className="ambience__arc ambience__arc--end" />
    </div>
  );
}
