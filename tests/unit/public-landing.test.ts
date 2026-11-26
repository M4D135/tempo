// La racine du site conduit à la connexion ; la vitrine ne se sert que sur
// demande explicite de l'exploitant.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { homeDestination, isPublicLandingEnabled } from '@/lib/public-landing';

describe('racine du site', () => {
  it('n’active la vitrine que pour la valeur exacte 1', () => {
    expect(isPublicLandingEnabled({})).toBe(false);
    expect(isPublicLandingEnabled({ TEMPO_PUBLIC_LANDING: '' })).toBe(false);
    expect(isPublicLandingEnabled({ TEMPO_PUBLIC_LANDING: '0' })).toBe(false);
    expect(isPublicLandingEnabled({ TEMPO_PUBLIC_LANDING: 'true' })).toBe(false);
    expect(isPublicLandingEnabled({ TEMPO_PUBLIC_LANDING: '1' })).toBe(true);
  });

  it('conduit une personne non connectée à la page de connexion', () => {
    expect(homeDestination({ firstRunPending: false, landingEnabled: false, signedIn: false })).toBe('/login');
  });

  it('conduit une personne connectée à son accueil', () => {
    expect(homeDestination({ firstRunPending: false, landingEnabled: false, signedIn: true })).toBe('/accueil');
  });

  it('fait passer l’assistant de première installation avant tout', () => {
    for (const landingEnabled of [false, true]) {
      for (const signedIn of [false, true]) {
        expect(homeDestination({ firstRunPending: true, landingEnabled, signedIn })).toBe('/premiere-installation');
      }
    }
  });

  it('sert la vitrine seulement quand l’exploitant la demande', () => {
    expect(homeDestination({ firstRunPending: false, landingEnabled: true, signedIn: false })).toBeNull();
    expect(homeDestination({ firstRunPending: false, landingEnabled: true, signedIn: true })).toBeNull();
  });

  it('branche la page d’accueil sur cette règle', () => {
    const page = readFileSync(path.resolve(__dirname, '../../src/app/(public)/page.tsx'), 'utf8');
    expect(page).toContain('homeDestination(');
    expect(page).toContain('isPublicLandingEnabled()');
    expect(page).toContain('if (destination) redirect(destination);');
  });

  it('ne livre la vitrine ni au pack Linux ni par défaut', () => {
    const template = readFileSync(path.resolve(__dirname, '../../deploy/linux/templates/env.app.example'), 'utf8');
    expect(template).not.toMatch(/^TEMPO_PUBLIC_LANDING=/m);
    const example = readFileSync(path.resolve(__dirname, '../../.env.example'), 'utf8');
    expect(example).not.toMatch(/^TEMPO_PUBLIC_LANDING=/m);
  });
});
