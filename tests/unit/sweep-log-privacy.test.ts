// Journal E §9 : le balayage d'offboarding n'écrit ni courriel ni nom dans
// journald ; il identifie les comptes par leur identifiant.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('journal du balayage d’offboarding', () => {
  it('ne lit ni n’écrit de courriel ou de nom', () => {
    const script = readFileSync('scripts/run-offboarding-sweep.ts', 'utf8');
    expect(script).not.toMatch(/\bemail: true\b|firstName: true|lastName: true/);
    expect(script).not.toMatch(/console\.(log|error)\([^;]*\.(email|firstName|lastName)/);
  });
});
