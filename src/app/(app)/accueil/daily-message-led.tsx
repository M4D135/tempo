'use client';

import type { CSSProperties } from 'react';
import { useState } from 'react';
import Link from 'next/link';
import { Settings2 } from 'lucide-react';
import { TeamAvatar } from '@/components/team-avatar';
import {
  LED_FONT_FAMILY_STACKS,
  type DailyMessageAppearance,
} from '@/server/domain/daily-messages';
import type { DashboardDailyMessage } from '@/server/services/daily-messages';

interface LedStyle extends CSSProperties {
  '--led-accent': string;
  '--led-ink': string;
  '--led-duration'?: string;
  '--led-min-height'?: string;
  '--led-font-scale'?: string;
  '--led-bg-top'?: string;
  '--led-bg-bottom'?: string;
  '--font-led'?: string;
}

type Rgb = readonly [number, number, number];

const LED_BACKGROUND: Rgb = [5, 8, 11];
const DEFAULT_TEAM_COLOR: Rgb = [84, 87, 214];
/** Contraste minimal accepté pour une paire texte/fond personnalisée (AA large, AAA visé par ledInkFor). */
const MIN_TEXT_CONTRAST = 4.5;

const LED_HEIGHT_REM: Record<DailyMessageAppearance['height'], string> = {
  COMPACT: '2.6rem',
  NORMAL: '3.2rem',
  LARGE: '4.2rem',
};

function parseHexColor(color: string): Rgb {
  const value = color.trim();
  const short = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
  if (short) {
    return [
      Number.parseInt(`${short[1]}${short[1]}`, 16),
      Number.parseInt(`${short[2]}${short[2]}`, 16),
      Number.parseInt(`${short[3]}${short[3]}`, 16),
    ];
  }
  const full = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value);
  if (!full) return DEFAULT_TEAM_COLOR;
  return [
    Number.parseInt(full[1], 16),
    Number.parseInt(full[2], 16),
    Number.parseInt(full[3], 16),
  ];
}

function luminance([red, green, blue]: Rgb): number {
  const linear = [red, green, blue].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4;
  });
  return (0.2126 * linear[0]) + (0.7152 * linear[1]) + (0.0722 * linear[2]);
}

function contrastRatio(foreground: Rgb, background: Rgb): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function mixWithWhite(color: Rgb, amount: number): Rgb {
  return color.map((channel) => (
    Math.round(channel + ((255 - channel) * amount))
  )) as unknown as Rgb;
}

function rgbToHex(color: Rgb): string {
  return `#${color.map((channel) => (
    channel.toString(16).padStart(2, '0')
  )).join('')}`;
}

/**
 * Conserve la teinte de l'équipe tout en visant un contraste AAA sur le fond
 * sombre du panneau. Les couleurs invalides reçoivent la teinte Tempo.
 */
export function ledInkFor(teamColor: string): string {
  const source = parseHexColor(teamColor);
  for (let white = 0.18; white <= 1; white += 0.04) {
    const candidate = mixWithWhite(source, white);
    if (contrastRatio(candidate, LED_BACKGROUND) >= 7) {
      return rgbToHex(candidate);
    }
  }
  return '#ffffff';
}

function durationFor(text: string): string {
  return `${Math.max(18, Math.min(46, Math.round(text.length * 0.24)))}s`;
}

function mixWithBlack(color: Rgb, amount: number): Rgb {
  return color.map((channel) => Math.round(channel * (1 - amount))) as unknown as Rgb;
}

/**
 * Résout l'apparence effective du bandeau : les couleurs libres ne passent
 * QUE si leur contraste réel reste lisible — sinon retour à l'encre calculée
 * et au dégradé sombre historique. Pure et testable.
 */
export function resolveLedStyle(
  item: Pick<DashboardDailyMessage, 'teamColor'> & {
    appearance?: Partial<DailyMessageAppearance> | null;
  },
): LedStyle {
  const appearance = item.appearance ?? {
    bgColor: null, textColor: null, fontFamily: 'SYSTEM', fontScale: 100, height: 'NORMAL',
  };
  let ink = ledInkFor(item.teamColor);
  let backgroundVars: Pick<LedStyle, '--led-bg-top' | '--led-bg-bottom'> = {};
  if (appearance.textColor) {
    const background = appearance.bgColor
      ? parseHexColor(appearance.bgColor)
      : LED_BACKGROUND;
    if (contrastRatio(parseHexColor(appearance.textColor), background) >= MIN_TEXT_CONTRAST) {
      ink = appearance.textColor;
    }
  }
  if (appearance.bgColor) {
    const base = parseHexColor(appearance.bgColor);
    const [top, bottom] = appearance.bgColor === null
      ? [LED_BACKGROUND, LED_BACKGROUND]
      : [base, mixWithBlack(base, 0.45)];
    backgroundVars = {
      '--led-bg-top': `rgb(${top.join(' ')})`,
      '--led-bg-bottom': `rgb(${bottom.join(' ')})`,
    };
  }
  return {
    '--led-accent': item.teamColor,
    '--led-ink': ink,
    ...backgroundVars,
    '--led-min-height': LED_HEIGHT_REM[appearance.height ?? 'NORMAL'],
    '--led-font-scale': String((appearance.fontScale ?? 100) / 100),
    ...(appearance.fontFamily && appearance.fontFamily !== 'SYSTEM'
      ? { '--font-led': LED_FONT_FAMILY_STACKS[appearance.fontFamily] }
      : {}),
  };
}

export function DailyMessageLed({
  items,
  canManage,
  initialTeamId,
}: {
  items: DashboardDailyMessage[];
  canManage: boolean;
  initialTeamId?: string | null;
}) {
  const preferredTeamId = items.some((item) => item.teamId === initialTeamId)
    ? initialTeamId
    : items[0]?.teamId ?? '';
  const [selectedTeamId, setSelectedTeamId] = useState(preferredTeamId);
  if (items.length === 0) return null;
  const item = items.find((candidate) => candidate.teamId === selectedTeamId)
    ?? items.find((candidate) => candidate.teamId === preferredTeamId)
    ?? items[0];
  if (!item) return null;

  return (
    <section aria-label="Message du jour" className="space-y-2">
      {items.length > 1 && (
        <div className="daily-message-led__switcher">
          <label>
            <span className="sr-only">Équipe affichée</span>
            <select
              value={item.teamId}
              onChange={(event) => setSelectedTeamId(event.target.value)}
              aria-label="Choisir l’équipe dont afficher le message"
            >
              {items.map((candidate) => (
                <option key={candidate.teamId} value={candidate.teamId}>
                  {candidate.teamName}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {(() => {
        const title = item.label?.trim() || null;
        const fullText = title
          ? `${title} — ${item.message.text}`
          : item.message.text;
        return (
          <div
            key={item.teamId}
            className="daily-message-led"
            style={{
              '--led-duration': durationFor(fullText),
              ...resolveLedStyle(item),
            } as LedStyle}
          >
            <span
              className="daily-message-led__identity"
              title={item.teamName}
              aria-label={item.teamName}
            >
              <TeamAvatar
                teamId={item.teamId}
                name={item.teamName}
                color={item.teamColor}
                kind={item.teamAvatar.kind}
                value={item.teamAvatar.value}
                zoom={item.teamAvatar.zoom}
                offsetX={item.teamAvatar.offsetX}
                offsetY={item.teamAvatar.offsetY}
                size="sm"
                className="daily-message-led__avatar"
              />
            </span>
            <div
              className="daily-message-led__viewport"
              tabIndex={0}
              aria-label={fullText}
              title="Survolez ou sélectionnez le panneau pour mettre le défilement en pause."
            >
              <span className="sr-only">{fullText}</span>
              <span className="daily-message-led__track" aria-hidden>
                {title && (
                  <>
                    <span className="daily-message-led__title">{title}</span>
                    <span className="daily-message-led__separator">◆</span>
                  </>
                )}
                <span className="daily-message-led__text">{item.message.text}</span>
              </span>
            </div>
            {canManage && (
              <Link
                href="/admin/messages-du-jour"
                className="daily-message-led__settings"
                aria-label={`Régler le message de l’équipe ${item.teamName}`}
                title="Régler le message du jour"
              >
                <Settings2 className="h-3.5 w-3.5" aria-hidden />
              </Link>
            )}
          </div>
        );
      })()}
    </section>
  );
}
