import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('transmet les arguments au scope sans shell intermédiaire et conserve son échec', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tempo-scope-'));
  try {
    writeFileSync(join(directory, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 43\n', { mode: 0o700 });
    const result = spawnSync('bash', ['deploy/vps/run-in-scope.sh', 'bash', '/path with spaces/install.sh', '--provision-only', 'literal;$(false)'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    expect(result.status).toBe(43);
    const args = result.stdout.trim().split('\n');
    expect(args).toEqual(expect.arrayContaining(['--scope', 'MemoryHigh=6G', 'MemoryMax=8G', 'CPUWeight=25', '/path with spaces/install.sh', 'literal;$(false)']));
    expect(args.slice(-6)).toEqual(['-n', '10', 'bash', '/path with spaces/install.sh', '--provision-only', 'literal;$(false)']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
