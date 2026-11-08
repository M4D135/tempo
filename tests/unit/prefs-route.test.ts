// Constat U9 : préférences d'affichage par route API, plus par action serveur
// (un cookie posé par une action re-rend toute la page) ; lectures mémoïsées.
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('préférences et lectures du rendu', () => {
  it('aucun composant n’écrit une préférence par action serveur', () => {
    expect(existsSync('src/app/(app)/prefs-actions.ts')).toBe(false);
    expect(execFileSync('bash', ['-c', 'grep -rl "setPrefAction" src || true'], { encoding: 'utf8' }).trim()).toBe('');
    expect(readFileSync('src/lib/save-pref.ts', 'utf8')).toContain("fetch('/api/v1/prefs'");
    expect(readFileSync('src/app/api/v1/prefs/route.ts', 'utf8')).toContain('savePreference(');
    expect(readFileSync('src/components/app-shell.tsx', 'utf8')).not.toMatch(/setSidebarCollapsed\(\(v\) => \{[^}]*savePref/);
  });

  it('les chargeurs relus par un même rendu sont mémoïsés', () => {
    expect(readFileSync('src/server/services/feature-configuration.ts', 'utf8')).toContain('const cachedFeatureStates = cache(');
    expect(readFileSync('src/server/services/celebrations.ts', 'utf8')).toContain('export const getCelebrationSettings = cache(');
    expect(readFileSync('src/server/services/team-scope.ts', 'utf8')).toContain('const cachedActiveTeamIds = cache(');
  });
});
