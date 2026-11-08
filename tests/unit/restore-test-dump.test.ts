// Constat X10 : le contrôle de restauration prend le dernier dump quotidien
// PROD, jamais l'instantané « before-dev-refresh » d'un rafraîchissement DEV.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('choix du dump à restaurer', () => {
  it('ignore l’instantané de rafraîchissement DEV, même plus récent', () => {
    const script = readFileSync('deploy/vps/restore-test.sh', 'utf8');
    const pattern = /-name '(tempo_prod-[^']+)'/.exec(script)?.[1];
    expect(pattern).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'tempo-dumps-'));
    try {
      const daily = join(dir, 'tempo_prod-20261001T033000.dump');
      const refresh = join(dir, 'tempo_prod-before-dev-refresh-20261002T100000.dump');
      writeFileSync(daily, 'x'); writeFileSync(refresh, 'y');
      utimesSync(daily, new Date('2026-10-01T03:30:00Z'), new Date('2026-10-01T03:30:00Z'));
      const found = execFileSync('find', [dir, '-maxdepth', '1', '-type', 'f', '-name', pattern!], { encoding: 'utf8' }).trim().split('\n');
      expect(found).toEqual([daily]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
