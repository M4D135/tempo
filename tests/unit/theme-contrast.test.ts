import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../../src/app/globals.css', import.meta.url), 'utf8');

function declarations(selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`).exec(css)?.[1] ?? '';
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]),
  );
}

function rgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function resolveColor(value: string, tokens: Record<string, string>): string {
  const variable = /^var\(--([\w-]+)\)$/.exec(value);
  if (variable) return resolveColor(tokens[variable[1]!]!, tokens);
  const mix = /^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/.exec(value);
  if (!mix) return value;
  const ratio = Number(mix[2]) / 100;
  const first = rgb(resolveColor(tokens[mix[1]!]!, tokens));
  const second = rgb(resolveColor(tokens[mix[3]!]!, tokens));
  const mixed = first.map((channel, index) => Math.round(channel * ratio + second[index]! * (1 - ratio)));
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

const root = declarations(':root');
const dark = declarations('.dark');
const themes = [...css.matchAll(/\[data-theme='([^']+)'\]\s*\{/g)].map((match) => match[1]!);

describe('contraste des thèmes', () => {
  for (const theme of ['default', ...themes]) {
    for (const mode of ['clair', 'sombre'] as const) {
      it(`${theme} ${mode} conserve les contrastes des commandes et repères`, () => {
        const themed = theme === 'default' ? {} : declarations(`[data-theme='${theme}']`);
        const themedDark = theme === 'default' ? {} : declarations(`[data-theme='${theme}'].dark`);
        const tokens = mode === 'clair'
          ? { ...root, ...themed }
          : { ...root, ...dark, ...themed, ...themedDark };

        const checks: Array<[string, string]> = [
          ['primary', 'primary-fg'],
          ['primary-ink', 'primary-soft'],
          ['primary-ink', 'bg'],
          ['danger', 'danger-fg'],
          ['coral', 'coral-fg'],
          ['fg', 'bg'], ['fg', 'bg-raised'], ['fg', 'bg-sunken'],
          ['fg-muted', 'bg'], ['fg-muted', 'bg-raised'], ['fg-muted', 'bg-sunken'],
          ['fg-faint', 'bg'], ['fg-faint', 'bg-raised'], ['fg-faint', 'bg-sunken'],
          ['warning', 'warning-soft'],
        ];
        for (const [foreground, background] of checks) {
          expect(
            contrast(resolveColor(tokens[foreground]!, tokens), resolveColor(tokens[background]!, tokens)),
            `${foreground} sur ${background}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }
});
