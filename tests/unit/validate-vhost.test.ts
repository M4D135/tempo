// Constat X7 : le vhost candidat est validé, assemblé comme le fait
// l'applicateur partagé, avant la bascule de release. Script réel, faux HOME,
// faux binaire caddy qui enregistre ce qu'il reçoit.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function harness(options: { envFile?: string; caddyStatus?: number }) {
  const home = mkdtempSync(join(tmpdir(), 'tempo-vhost-'));
  const vhosts = join(home, 'apps/caddy-shared/vhosts.d');
  mkdirSync(vhosts, { recursive: true });
  writeFileSync(join(home, 'root.Caddyfile'), '{\n\tadmin localhost:2019\n}\n');
  writeFileSync(join(vhosts, 's.estrasse.fr.Caddyfile'), 's.estrasse.fr {\n\trespond "VIGIE"\n}\n');
  writeFileSync(join(vhosts, 'tempo.estrasse.fr.Caddyfile'), 'tempo.estrasse.fr {\n\trespond "ANCIEN"\n}\n');
  writeFileSync(join(vhosts, 'staging.estrasse.fr.Caddyfile'), 'staging.estrasse.fr {\n\trespond "RETIRÉ"\n}\n');
  if (options.envFile !== undefined) { mkdirSync(join(home, '.config/tempo'), { recursive: true }); writeFileSync(join(home, '.config/tempo/nonprod-auth.env'), options.envFile); }
  const caddy = join(home, 'caddy');
  writeFileSync(caddy, `#!/usr/bin/env bash\ncp "$3" "${home}/assembled"\nprintf '%s|%s' "\${TEMPO_NONPROD_USER-}" "\${TEMPO_NONPROD_HASH-}" >"${home}/env"\nexit ${options.caddyStatus ?? 0}\n`);
  chmodSync(caddy, 0o755);
  const result = spawnSync('bash', [resolve('deploy/vps/validate-vhost.sh'), resolve('deploy/vps/tempo.estrasse.fr.Caddyfile')],
    { env: { ...process.env, HOME: home, CADDY_BIN: caddy, CADDY_ROOT_FILE: join(home, 'root.Caddyfile') }, encoding: 'utf8' });
  const readBack = (name: string) => { try { return readFileSync(join(home, name), 'utf8'); } catch { return ''; } };
  return { result, assembled: readBack('assembled'), env: readBack('env') };
}

describe('validation du vhost Tempo avant la bascule', () => {
  it('assemble racine, autres vhosts et candidat, sans l’ancien bloc Tempo ni l’ancien staging', () => {
    const { result, assembled } = harness({});
    expect(result.status).toBe(0);
    expect(assembled).toContain('admin localhost:2019');
    expect(assembled).toContain('respond "VIGIE"');
    expect(assembled).toContain('basic_auth');
    expect(assembled).not.toContain('ANCIEN');
    expect(assembled).not.toContain('RETIRÉ');
  });
  it('passe les variables d’accès telles quelles, « $ » compris', () => {
    const hash = '$2a$14$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234';
    const { result, env } = harness({ envFile: `TEMPO_NONPROD_USER=tempo-acces\nTEMPO_NONPROD_HASH=${hash}\nAUTRE=ignore\n` });
    expect(result.status).toBe(0);
    expect(env).toBe(`tempo-acces|${hash}`);
  });
  it('sans fichier d’accès, aucune variable : Caddy appliquera la valeur fermée par défaut', () => {
    expect(harness({}).env).toBe('|');
  });
  it('un refus de caddy adapt fait échouer la validation', () => {
    expect(harness({ caddyStatus: 1 }).result.status).not.toBe(0);
  });
});
