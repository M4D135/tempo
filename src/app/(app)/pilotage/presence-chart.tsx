// Graphique de présence sur 14 jours : barres empilées présent / provisoire /
// absent, rhythmées par les rythmes individuels et les fériés du site.
// SVG serveur pur — aucune dépendance, aucun JavaScript client.

import { formatMediumFr } from '@/lib/dates';

export interface PresenceDayPoint {
  date: string;
  weekday: number; // 1 = lundi … 7 = dimanche
  scheduled: number;
  present: number;
  tentative: number;
  away: number;
}

const HEIGHT = 168;
const BAR_AREA = 128;
const LABEL_AREA = 26;
const GAP = 6;

export function PresenceChart({ days }: { days: PresenceDayPoint[] }) {
  if (days.length === 0) return null;
  const width = days.length * 40;
  const max = Math.max(
    1,
    ...days.map((day) => day.scheduled),
  );
  const barWidth = 40 - GAP;
  const scale = (value: number) => Math.round((value / max) * BAR_AREA);

  return (
    <figure className="space-y-3">
      <svg
        viewBox={`0 0 ${width} ${HEIGHT}`}
        className="w-full h-44"
        role="img"
        aria-label="Présences prévues sur les 14 prochains jours"
        preserveAspectRatio="none"
      >
        {days.map((day, index) => {
          const x = index * 40 + GAP / 2;
          const isWeekend = day.weekday >= 6;
          // Palette pastel : les couleurs métier restent lisibles, l'intensité
          // s'adoucit (fill-opacity) — le graphique accompagne, il ne crie pas.
          const segments = [
            { value: day.present, fill: 'var(--success)', opacity: 0.62 },
            { value: day.tentative, fill: 'var(--warning)', opacity: 0.6 },
            { value: day.away, fill: 'var(--coral)', opacity: 0.55 },
          ];
          let yOffset = BAR_AREA;
          const rects = segments.map((segment, segmentIndex) => {
            if (segment.value <= 0) return null;
            const segmentHeight = Math.max(segment.value > 0 ? 3 : 0, scale(segment.value));
            yOffset -= segmentHeight;
            return (
              <rect
                key={segmentIndex}
                x={x}
                y={HEIGHT - LABEL_AREA - yOffset}
                width={barWidth}
                height={segmentHeight}
                fill={segment.fill}
                rx={2}
                fillOpacity={segment.opacity}
                opacity={isWeekend ? 0.5 : 1}
              />
            );
          });
          return (
            <g key={day.date}>
              <title>
                {`${formatMediumFr(day.date)} — ${day.present} présents, ${day.away} absents`}
                {day.tentative > 0 ? `, ${day.tentative} provisoires` : ''}
              </title>
              {isWeekend && (
                <rect
                  x={x - GAP / 2}
                  y={HEIGHT - LABEL_AREA - BAR_AREA}
                  width={40}
                  height={BAR_AREA}
                  fill="var(--color-sunken, #eceef2)"
                  opacity={0.5}
                  rx={3}
                />
              )}
              {rects}
              <text
                x={x + barWidth / 2}
                y={HEIGHT - 8}
                textAnchor="middle"
                fontSize={11}
                fill="var(--color-muted, #6b7280)"
              >
                {day.date.slice(8, 10)}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-success/60" aria-hidden /> Présents
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-warning/60" aria-hidden /> Demande en attente
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-coral/55" aria-hidden /> Absents
        </span>
        <span>Week-ends estompés · rythmes individuels et fériés inclus</span>
      </figcaption>
    </figure>
  );
}
