import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Ces tests n'examinent PAS la documentation du pack : ils exécutent réellement
// le code d'installation (rendu des environnements, validateur d'état, script de
// construction) et vérifient les invariants de sécurité qui, s'ils sautent,
// cassent une instance réelle ou exposent une donnée.

const ROOT = path.resolve(__dirname, '..', '..');
const PACK = path.join(ROOT, 'deploy', 'linux');
const STATE_VALIDATOR = path.join(PACK, 'bin', 'tempo-state.mjs');

type Run = { ok: boolean; stdout: string; stderr: string; status: number };

function run(command: string, args: string[], options: { env?: Record<string, string>; cwd?: string } = {}): Run {
  try {
    const stdout = execFileSync(command, args, {
      encoding: 'utf8',
      cwd: options.cwd ?? ROOT,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '', status: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; status?: number };
    return {
      ok: false,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
      status: failure.status ?? 1,
    };
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

// ── Rendu des environnements : le VRAI code de lib/render.sh ─────────────────
const SYNTHETIC_SECRETS: Record<string, string> = {
  POSTGRES_PASSWORD: 'synthese-super',
  OPERATOR_PASSWORD: 'synthese-operateur',
  BOOTSTRAP_PASSWORD: 'synthese-amorce',
  PROD_DB_PASSWORD: 'synthese-prod',
  DEV_DB_PASSWORD: 'synthese-dev',
  STAGING_DB_PASSWORD: 'synthese-staging',
  SSO_SECRET_KEY_PROD: 'sso-prod',
  SSO_SECRET_KEY_DEV: 'sso-dev',
  SSO_SECRET_KEY_STAGING: 'sso-staging',
  MAIL_ACTION_SECRET_PROD: 'mail-prod',
  MAIL_ACTION_SECRET_DEV: 'mail-dev',
  MAIL_ACTION_SECRET_STAGING: 'mail-staging',
  NEXT_KEY_PROD: 'next-prod',
  NEXT_KEY_DEV: 'next-dev',
  NEXT_KEY_STAGING: 'next-staging',
  PROD_ADMIN_PASSWORD: 'admin-prod',
  DEV_ADMIN_PASSWORD: 'admin-dev',
  STAGING_ADMIN_PASSWORD: 'admin-staging',
  IDENTITY_READ_TOKEN: 'jeton-lecture-partage',
  IDENTITY_HOST_TOKEN: 'jeton-ecriture-hote',
};

function fixtureStateDir(): string {
  const dir = tempDir('tempo-render-');
  const secrets = path.join(dir, 'secrets');
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const body = Object.entries(SYNTHETIC_SECRETS)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  writeFileSync(path.join(secrets, 'env.secrets'), `${body}\n`, { mode: 0o600 });
  return dir;
}

function renderAll(stateDir: string, overrides: Record<string, string> = {}): Run {
  const script = `
    set -euo pipefail
    source '${PACK}/lib/common.sh'
    source '${PACK}/lib/render.sh'
    export TEMPO_SECRETS_DIR='${stateDir}/secrets'
    export TEMPO_LAN_HOST="\${TEMPO_LAN_HOST:-10.0.0.7}"
    export TEMPO_HTTPS_PORT="\${TEMPO_HTTPS_PORT:-8443}"
    export TEMPO_HTTP_PORT="\${TEMPO_HTTP_PORT:-8080}"
    export TEMPO_ORGANIZATION="\${TEMPO_ORGANIZATION:-acme-livraison}"
    export TEMPO_DEV_ADMIN_LOGIN="\${TEMPO_DEV_ADMIN_LOGIN:-admin.local}"
    export TEMPO_IDENTITY_READ_TOKEN="${SYNTHETIC_SECRETS.IDENTITY_READ_TOKEN}"
    export TEMPO_IDENTITY_HOST_TOKEN="${SYNTHETIC_SECRETS.IDENTITY_HOST_TOKEN}"
    render_postgres_env '${stateDir}/secrets/env.postgres'
    render_app_env prod '${stateDir}/secrets/env.prod'
    render_app_env dev '${stateDir}/secrets/env.dev'
    render_app_env staging '${stateDir}/secrets/env.staging'
    render_proxy_env '${stateDir}/secrets/env.proxy'
  `;
  return run('bash', ['-c', script], { env: overrides });
}

function readEnvFile(stateDir: string, name: string): Map<string, string> {
  const content = readFileSync(path.join(stateDir, 'secrets', name), 'utf8');
  const entries = new Map<string, string>();
  for (const line of content.split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) entries.set(line.slice(0, index), line.slice(index + 1));
  }
  return entries;
}

describe('rendu des fichiers d’environnement (lib/render.sh exécuté)', () => {
  const stateDir = fixtureStateDir();
  const result = renderAll(stateDir);

  it('réussit et ne laisse aucun jeton __NOM__ non résolu', () => {
    expect(result.stderr).toBe('');
    expect(result.ok).toBe(true);
    for (const name of ['env.prod', 'env.dev', 'env.staging', 'env.postgres', 'env.proxy']) {
      const content = readFileSync(path.join(stateDir, 'secrets', name), 'utf8');
      expect(content, name).not.toMatch(/__[A-Z0-9_]+__/);
    }
  });

  it('chaque environnement pointe sur SA base et son rôle', () => {
    for (const env of ['prod', 'dev', 'staging'] as const) {
      const entries = readEnvFile(stateDir, `env.${env}`);
      expect(entries.get('DATABASE_URL'), env).toContain(`@postgres:5432/tempo_${env}`);
      expect(entries.get('TEMPO_ENV'), env).toBe(env);
      expect(entries.get('SESSION_COOKIE_NAME'), env).toBe(`tempo_${env}_session`);
      // Cloisonnement des secrets : le mot de passe d'un autre environnement
      // ne doit jamais fuiter dans un fichier d'environnement.
      for (const other of ['prod', 'dev', 'staging'] as const) {
        if (other === env) continue;
        expect(entries.get('DATABASE_URL'), env).not.toContain(SYNTHETIC_SECRETS[`${other.toUpperCase()}_DB_PASSWORD`]);
      }
    }
  });

  it('réserve le jeton d’écriture à l’hôte d’autorité et le mot de passe dev au dev', () => {
    const prod = readEnvFile(stateDir, 'env.prod');
    const dev = readEnvFile(stateDir, 'env.dev');
    const staging = readEnvFile(stateDir, 'env.staging');

    expect(prod.get('TEMPO_IDENTITY_HOST_TOKEN')).toBe(SYNTHETIC_SECRETS.IDENTITY_HOST_TOKEN);
    expect(dev.get('TEMPO_IDENTITY_HOST_TOKEN')).toBe('');
    expect(staging.get('TEMPO_IDENTITY_HOST_TOKEN')).toBe('');

    // STAGING reste LOCAL (décision D2) : il ne détient aucun jeton du magasin
    // commun, sinon sa configuration prétendrait le contraire de son behaviour.
    expect(prod.get('TEMPO_IDENTITY_AUTHORITY')).toBe('shared');
    expect(dev.get('TEMPO_IDENTITY_AUTHORITY')).toBe('shared');
    expect(staging.get('TEMPO_IDENTITY_AUTHORITY')).toBe('local');
    expect(prod.get('TEMPO_IDENTITY_AUTHORITY_TOKEN')).toBe(SYNTHETIC_SECRETS.IDENTITY_READ_TOKEN);
    expect(dev.get('TEMPO_IDENTITY_AUTHORITY_TOKEN')).toBe(SYNTHETIC_SECRETS.IDENTITY_READ_TOKEN);
    expect(staging.get('TEMPO_IDENTITY_AUTHORITY_TOKEN')).toBe('');
    expect(staging.get('TEMPO_IDENTITY_AUTHORITY_URL')).toBe('');

    // Le client DEV pointe sur une autorité réelle : une URL vide le ferait
    // retomber en local sans rien annoncer.
    //
    // La valeur est la BASE du client du produit, préfixe des routes internes
    // INCLUS. src/server/identity/authority.ts :: rawPost concatène cette valeur
    // avec « /authenticate » et « /identities/get-status » : rendre seulement
    // l'origine mettrait le client hors route, et le mode partagé échouerait en
    // panne technique alors que des sondes manuelles passeraient.
    expect(dev.get('TEMPO_IDENTITY_AUTHORITY_URL')).toBe('http://tempo-prod:3000/api/internal/identity');
    expect(dev.get('TEMPO_IDENTITY_AUTHORITY_URL')).toMatch(/\/api\/internal\/identity$/);
    expect(prod.get('TEMPO_IDENTITY_AUTHORITY_URL')).toBe('');

    expect(dev.get('TEMPO_DEV_ADMIN_PASSWORD')).toBe(SYNTHETIC_SECRETS.DEV_ADMIN_PASSWORD);
    expect(prod.get('TEMPO_DEV_ADMIN_PASSWORD')).toBe('');
    expect(staging.get('TEMPO_DEV_ADMIN_PASSWORD')).toBe('');

    // Le dev s'ouvre sur LA MÊME organisation que la production, sinon
    // l'appairage d'identité échoue à l'usage.
    expect(dev.get('TEMPO_DEV_SELF_PROVISION_ORG')).toBe('acme-livraison');
    expect(dev.get('TEMPO_DEV_ADMIN_ORG')).toBe('acme-livraison');
  });

  it('écrit une origine publique cohérente entre l’app et le proxy', () => {
    const prod = readEnvFile(stateDir, 'env.prod');
    const proxy = readEnvFile(stateDir, 'env.proxy');
    expect(prod.get('APP_BASE_URL')).toBe('https://10.0.0.7:8443');
    expect(proxy.get('TEMPO_PUBLIC_ORIGIN')).toBe('https://10.0.0.7:8443');
  });

  // Budget aligné sur les voisins de ce describe : ce cas lance un vrai rendu
  // shell (renderAll), mesuré au-delà du défaut de 5 s sous charge.
  it('fait écouter le proxy sur ses ports INTERNES, quel que soit le port externe', () => {
    const proxy = readEnvFile(stateDir, 'env.proxy');
    // Compose mappe 8443 (externe) -> 443 (interne). Si l'étiquette de site
    // portait 8443, Caddy écouterait sur un port que personne ne joint.
    expect(proxy.get('TEMPO_SITE_ADDRESS')).toBe('10.0.0.7:443');
    expect(proxy.get('TEMPO_HTTP_SITE_ADDRESS')).toBe('10.0.0.7:80');
    expect(proxy.get('TEMPO_PUBLIC_ORIGIN')).toBe('https://10.0.0.7:8443');

    const bare = fixtureStateDir();
    expect(renderAll(bare, { TEMPO_HTTPS_PORT: '443' }).ok).toBe(true);
    expect(readEnvFile(bare, 'env.proxy').get('TEMPO_SITE_ADDRESS')).toBe('10.0.0.7:443');
    rmSync(bare, { recursive: true, force: true });
  }, 30_000);

  it('redirige le HTTP entrant vers l’origine publique, port externe compris', () => {
    const caddyfile = readFileSync(path.join(PACK, 'compose', 'caddy', 'Caddyfile'), 'utf8');
    expect(caddyfile).toContain('{$TEMPO_HTTP_SITE_ADDRESS}');
    // La cible doit venir de l'Origine configurée : « {host} » renverrait le
    // port HTTP et enverrait le client sur un port fermé.
    expect(caddyfile).toMatch(/redir \{\$TEMPO_PUBLIC_ORIGIN\}\{uri\} 308/);
    expect(caddyfile).not.toMatch(/redir https:\/\/\{host\}/);
    // Invariants conservés malgré l'ajout du site HTTP.
    expect(caddyfile).toContain('basic_auth');
    expect(caddyfile).toMatch(/path \/api\/internal \/api\/internal\/\*/);
    expect(caddyfile).toContain('tempo_runtime=dev');
  });

  it('valide un fichier d’environnement déjà en place au lieu de le laisser passer', () => {
    const persisted = fixtureStateDir();
    expect(renderAll(persisted).ok).toBe(true);
    const file = path.join(persisted, 'secrets', 'env.staging');
    const tampered = readFileSync(file, 'utf8')
      .replace('TEMPO_IDENTITY_AUTHORITY=local', 'TEMPO_IDENTITY_AUTHORITY=shared');
    writeFileSync(file, tampered, { mode: 0o600 });
    const rerun = renderAll(persisted);
    expect(rerun.ok).toBe(false);
    expect(rerun.stderr).toContain('staging');
    // Le fichier fautif n'est pas écrasé au passage : la correction appartient
    // à l'exploitant, pas à une régénération silencieuse.
    expect(readFileSync(file, 'utf8')).toContain('TEMPO_IDENTITY_AUTHORITY=shared');
    rmSync(persisted, { recursive: true, force: true });
  }, 30_000);

  it('refuse un proxy persisté qui ne peut pas servir la redirection HTTP', () => {
    const persisted = fixtureStateDir();
    expect(renderAll(persisted).ok).toBe(true);
    const file = path.join(persisted, 'secrets', 'env.proxy');
    // Fichier d'une installation antérieure : pas de site HTTP. Le parseur Caddy
    // refuserait « {$TEMPO_HTTP_SITE_ADDRESS} » non résolu.
    writeFileSync(file, readFileSync(file, 'utf8')
      .split('\n').filter((line) => !line.startsWith('TEMPO_HTTP_SITE_ADDRESS=')).join('\n'), { mode: 0o600 });
    const rerun = renderAll(persisted);
    expect(rerun.ok).toBe(false);
    expect(rerun.stderr).toContain('TEMPO_HTTP_SITE_ADDRESS');
    rmSync(persisted, { recursive: true, force: true });
  }, 30_000);

  // Même budget que les voisins de ce describe : le rendu lance de vrais
  // processus shell. Sous charge (typecheck concurrent) ce cas est mesuré à
  // ~5,8 s alors qu'il passe en ~4 s seul — budget trop court, pas échec
  // fonctionnel. Assertions inchangées.
  it('en 443, l’origine ne porte pas de port (sinon les cookies et SSO divergent)', () => {
    const bare = fixtureStateDir();
    const rendered = renderAll(bare, { TEMPO_HTTPS_PORT: '443' });
    expect(rendered.ok).toBe(true);
    expect(readEnvFile(bare, 'env.prod').get('APP_BASE_URL')).toBe('https://10.0.0.7');
    rmSync(bare, { recursive: true, force: true });
  }, 30_000);

  // Budget aligné sur les voisins : rendu shell réel, mesuré à ~6 s sous charge.
  // Un client qui joint l'instance par son adresse IPv4 n'envoie aucun SNI :
  // c'est « default_sni » du Caddyfile qui décide du certificat servi. La valeur
  // doit être l'hôte nu — ni port, ni schéma — quel que soit le port externe.
  it('donne au proxy un nom TLS par défaut égal à l’hôte servi, nu', () => {
    for (const host of ['192.168.1.50', 'tempo.lan', 'web1.dc2.rack3.lab4.example']) {
      const dir = fixtureStateDir();
      const rendered = renderAll(dir, { TEMPO_LAN_HOST: host, TEMPO_HTTPS_PORT: '8443' });
      expect(rendered.ok, `${host} : ${rendered.stderr}`).toBe(true);
      const proxy = readEnvFile(dir, 'env.proxy');
      expect(proxy.get('TEMPO_DEFAULT_SNI'), host).toBe(host);
      // Le port externe choisi par l'exploitant ne doit jamais entrer dans le
      // nom TLS : un SNI contient un nom sans port ; un accès IP n'en envoie pas.
      expect(proxy.get('TEMPO_DEFAULT_SNI')).not.toContain(':');
      // Et l'étiquette d'écoute interne reste 443/80, indépendamment de ce port.
      expect(proxy.get('TEMPO_SITE_ADDRESS')).toBe(`${host}:443`);
      expect(proxy.get('TEMPO_PUBLIC_ORIGIN')).toBe(`https://${host}:8443`);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuse un fichier proxy existant où le nom TLS par défaut manque', () => {
    const dir = fixtureStateDir();
    expect(renderAll(dir).ok).toBe(true);
    const file = path.join(dir, 'secrets', 'env.proxy');
    const before = readFileSync(file, 'utf8');
    expect(before).toContain('TEMPO_DEFAULT_SNI=10.0.0.7');
    // Installation antérieure à cette clé : le parseur Caddy refuserait
    // « {$TEMPO_DEFAULT_SNI} » non résolu. Le rendu doit refuser explicitement,
    // sans écraser ni compléter le fichier de l'exploitant.
    writeFileSync(file, before.split('\n').filter((line) => !line.startsWith('TEMPO_DEFAULT_SNI=')).join('\n'), { mode: 0o600 });
    const rerun = renderAll(dir);
    expect(rerun.ok).toBe(false);
    expect(rerun.stderr).toContain('TEMPO_DEFAULT_SNI');
    expect(readFileSync(file, 'utf8')).not.toContain('TEMPO_DEFAULT_SNI=');
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it('ne régénère jamais un fichier d’environnement déjà en place', () => {
    const before = readFileSync(path.join(stateDir, 'secrets', 'env.prod'), 'utf8');
    expect(renderAll(stateDir).ok).toBe(true);
    expect(readFileSync(path.join(stateDir, 'secrets', 'env.prod'), 'utf8')).toBe(before);
  }, 30_000);

  it('refuse de rendre si un secret manque (aucune régénération silencieuse)', () => {
    const broken = fixtureStateDir();
    const file = path.join(broken, 'secrets', 'env.secrets');
    const kept = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('NEXT_KEY_DEV='))
      .join('\n');
    writeFileSync(file, `${kept}\n`, { mode: 0o600 });
    const failure = renderAll(broken);
    expect(failure.ok).toBe(false);
    expect(failure.stderr).toContain('NEXT_KEY_DEV');
    expect(existsSync(path.join(broken, 'secrets', 'env.dev'))).toBe(false);
    rmSync(broken, { recursive: true, force: true });
  }, 30_000);

  it('pose des permissions 0600 sur chaque fichier rendu', () => {
    for (const name of ['env.prod', 'env.dev', 'env.staging', 'env.postgres', 'env.proxy']) {
      expect(statSync(path.join(stateDir, 'secrets', name)).mode & 0o777, name).toBe(0o600);
    }
  });
});

// ── État d’instance : unique source de vérité des scripts d'exploitation ─────
// Les états d'instance de test sont créés par la MÊME commande que celle que
// l'installateur invoque : un test qui fabriquerait son propre JSON ne prouverait
// rien sur l'installateur.
const INSTANCE_ID = 'a1b2c3d4e5f6071829';

function initArguments(overrides: Record<string, string> = {}): string[] {
  const base: Record<string, string> = {
    lanHost: '10.0.0.7',
    lanBind: '0.0.0.0',
    httpsPort: '8443',
    httpPort: '8080',
    organization: 'acme-livraison',
    adminEmail: 'admin@acme-livraison.lan',
    adminFirstName: 'Administrateur',
    adminLastName: 'Tempo',
    devAdminLogin: 'admin',
    authorityUrl: 'http://tempo-prod:3000/api/internal/identity',
    version: 'linux-20261024T090000Z-abc1234',
    sourceSha: 'b'.repeat(40),
    postgresImage: `postgres@sha256:${'d'.repeat(64)}`,
    caddyImage: `caddy@sha256:${'e'.repeat(64)}`,
    ...overrides,
  };
  return Object.entries(base).map(([key, value]) => `${key}=${value}`);
}

function initState(overrides: Record<string, string> = {}, instanceId = INSTANCE_ID) {
  const dir = tempDir('tempo-state-');
  const file = path.join(dir, 'instance.json');
  const result = run('node', [STATE_VALIDATOR, 'init', file, instanceId, ...initArguments(overrides)]);
  return { dir, file, result };
}

type State = {
  schemaVersion: number;
  instanceId: string;
  createdAt: string;
  project: string;
  containerPrefix: string;
  network: string;
  volumePrefix: string;
  status: string;
  devAdminLogin: string;
  authorityUrl: string;
  release: { version: string; sourceSha: string; image: string; imageId: string | null; updatedAt: string };
};

function readStateFile(file: string): State {
  return JSON.parse(readFileSync(file, 'utf8')) as State;
}

describe("création de l'état d'instance (tempo-state.mjs init, même chemin que l'installateur)", () => {
  it('écrit un état complet, validé, et le relit', () => {
    const { file, result } = initState();
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(INSTANCE_ID);
    expect(result.ok).toBe(true);

    const state = readStateFile(file);
    expect(state.schemaVersion).toBe(1);
    expect(state.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(state.status).toBe('installant');
    expect(state.instanceId).toBe(INSTANCE_ID);
    // Noms dérivés de l'identifiant : deux instances ne peuvent pas partager
    // un réseau ou un volume.
    expect(state.project).toBe(`tempo-${INSTANCE_ID}`);
    expect(state.network).toBe(`tempo-${INSTANCE_ID}`);
    expect(state.volumePrefix).toBe(`tempo_${INSTANCE_ID}`);
    expect(state.release.image).toBe(`tempo:${INSTANCE_ID}-${'b'.repeat(12)}`);
    expect(state.release.imageId).toBeNull();
    expect(state.release.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    expect(run('node', [STATE_VALIDATOR, 'validate', file]).ok).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('accepte l’identité d’une image construite localement (pas un digest de registre)', () => {
    const { file } = initState();
    const state = readStateFile(file);
    expect(state.release.image).toMatch(/^tempo:[a-z0-9][a-z0-9._:-]{0,79}$/);
    expect(state.release.image).not.toContain('@sha256:');
  });

  it('exige toujours un digest de registre pour les images tierces', () => {
    for (const [field, value] of [
      ['postgresImage', 'postgres:16'],
      ['caddyImage', 'caddy:2-alpine'],
    ] as const) {
      const { file, result } = initState({ [field]: value });
      expect(result.ok, field).toBe(false);
      expect(result.stderr, field).toContain(field);
      expect(existsSync(file), `${field} : aucun état partiel ne doit rester`).toBe(false);
    }
  });

  /**
   * Contrat d'URL de l'autorité (src/server/identity/authority.ts :: rawPost).
   *
   * Le client du produit concatène la valeur configurée avec « /authenticate »
   * et « /identities/get-status » : le préfixe des routes internes fait PARTIE
   * de la valeur. Une instance enregistrée avec la simple origine appellerait
   * donc une route inexistante — panne technique côté client, alors qu'une sonde
   * manuelle bien formée, elle, passerait.
   *
   * Le refus est FERMÉ et non destructif : rien n'est réécrit, aucun identifiant,
   * secret ou donnée n'est modifié pour « réparer » silencieusement.
   */
  it('refuse une URL d’autorité sans le préfixe des routes internes', () => {
    for (const bad of ['http://tempo-prod:3000', 'http://tempo-prod:3000/', 'http://tempo-prod:3000/api', 'http://tempo-prod:3000/api/internal/identity/']) {
      const { file, result } = initState({ authorityUrl: bad });
      expect(result.ok, bad).toBe(false);
      expect(result.stderr, bad).toContain("état d'instance refusé");
      expect(existsSync(file), `${bad} : aucun état partiel ne doit rester`).toBe(false);
    }
  });

  it('relit une instance déjà enregistrée sans réparer silencieusement', () => {
    const { file } = initState();
    const state = readStateFile(file);
    expect(state.authorityUrl).toBe('http://tempo-prod:3000/api/internal/identity');

    // Une instance déjà présente avec l'ancienne valeur est REFUSÉE à la
    // relecture, et le fichier reste intact à l'octet : l'exploitant est renvoyé
    // vers une correction explicite, aucune réécriture automatique.
    const onDisk = readFileSync(file, 'utf8');
    const stale = onDisk.replace('http://tempo-prod:3000/api/internal/identity', 'http://tempo-prod:3000');
    expect(stale).not.toBe(onDisk);
    writeFileSync(file, stale, { mode: 0o600 });
    const validation = run('node', [STATE_VALIDATOR, 'validate', file]);
    expect(validation.ok, 'une URL d’autorité hors contrat a été acceptée à la relecture').toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(stale);
  });

  it.each([
    ['un paramètre manquant', (args: string[]) => args.filter((a) => !a.startsWith('organization='))],
    ['un paramètre inconnu', (args: string[]) => [...args, 'volumePrefix=tempo_autre']],
    ['un paramètre dupliqué', (args: string[]) => [...args, 'lanHost=10.0.0.8']],
    ['un paramètre mal formé', (args: string[]) => [...args, 'lanHost']],
    ['un identifiant d’instance invalide', (args: string[]) => args, 'court'],
  ])('échoue sans rien laisser derrière lui : %s', (_label, mutate, badId = INSTANCE_ID) => {
    const dir = tempDir('tempo-state-');
    const file = path.join(dir, 'instance.json');
    const result = run('node', [STATE_VALIDATOR, 'init', file, badId, ...mutate(initArguments())]);
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("état d'instance refusé");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.tmp-${process.pid}`)).toBe(false);
  });

  it('refuse d’écraser un état existant', () => {
    const { file, result } = initState();
    expect(result.ok).toBe(true);
    const before = readFileSync(file, 'utf8');
    const second = run('node', [STATE_VALIDATOR, 'init', file, INSTANCE_ID, ...initArguments()]);
    expect(second.ok).toBe(false);
    expect(second.stderr).toContain('déjà présent');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('rejette un état rendu lisible par tout le monde', () => {
    const { file } = initState();
    chmodSync(file, 0o644);
    const result = run('node', [STATE_VALIDATOR, 'validate', file]);
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('permissions');
  });

  it('rejette des ports HTTP et HTTPS identiques', () => {
    const { result } = initState({ httpPort: '8443' });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('ports');
  });

  it('gèle l’identité de l’instance et n’autorise que la release à bouger', () => {
    const { file } = initState();
    for (const field of ['project', 'network', 'volumePrefix', 'lanHost', 'organization']) {
      const result = run('node', [STATE_VALIDATOR, 'set', file, field, 'tempo-intrus']);
      expect(result.ok, field).toBe(false);
      expect(result.stderr, field).toContain('status');
    }
    expect(run('node', [STATE_VALIDATOR, 'set', file, 'status', 'pret']).ok).toBe(true);
    expect(run('node', [STATE_VALIDATOR, 'get', file, 'status']).stdout).toBe('pret');

    const before = readStateFile(file);
    const newSha = 'c'.repeat(40);
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'release.sourceSha', newSha]).ok).toBe(true);
    const after = readStateFile(file);
    expect(after.release.sourceSha).toBe(newSha);
    expect(after.release.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // L'identité n'a pas bougé : les volumes restent ceux de l'instance.
    expect(after.volumePrefix).toBe(before.volumePrefix);
    expect(after.network).toBe(before.network);
  });

  it('n’accepte qu’une empreinte de contenu bien formée pour l’image locale', () => {
    const { file } = initState();
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'release.imageId', `sha256:${'f'.repeat(64)}`]).ok).toBe(true);
    expect(run('node', [STATE_VALIDATOR, 'get', file, 'release.imageId']).stdout).toBe(`sha256:${'f'.repeat(64)}`);
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'release.imageId', 'tempo:latest']).ok).toBe(false);
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'release.imageId', 'null']).ok).toBe(true);
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'release.updatedAt', 'x']).ok).toBe(false);
    expect(run('node', [STATE_VALIDATOR, 'release-set', file, 'project', 'x']).ok).toBe(false);
  });

  it('oblige l’installateur à passer par cette unique implémentation', () => {
    const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    expect(installer).toMatch(/tempo-state\.mjs" init /);
    expect(installer).not.toMatch(/fs\.writeFileSync\(file, JSON\.stringify\(\{\s*\n\s*sourceSha/);
    expect(installer).toMatch(/release\.version/);
    expect(installer).toMatch(/--non-interactive\) NON_INTERACTIVE=1/);
  });
});

// ── Épinglement des images et exposition réseau ──────────────────────────────
const DIGEST_REF = /^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/;

function lockedRefs(): Record<string, string> {
  const lock = readFileSync(path.join(PACK, 'images.lock'), 'utf8');
  const refs: Record<string, string> = {};
  let section = '';
  for (const line of lock.split('\n')) {
    const header = /^\[([a-z]+)\]$/.exec(line.trim());
    if (header) section = header[1];
    const ref = /^ref=(\S+)$/.exec(line.trim());
    if (ref && section) refs[section] = ref[1];
  }
  return refs;
}

describe('approvisionnement des images et exposition réseau', () => {
  it.each(['node', 'postgres', 'caddy'])('%s est épinglé par digest', (section) => {
    const ref = lockedRefs()[section];
    expect(ref, section).toBeDefined();
    expect(ref, section).toMatch(DIGEST_REF);
  });

  it('le Dockerfile ne peut pas retomber sur une référence flottante', () => {
    const dockerfile = readFileSync(path.join(PACK, 'Dockerfile'), 'utf8');
    const arg = /^ARG NODE_BASE=(\S+)$/m.exec(dockerfile);
    expect(arg, 'ARG NODE_BASE absent').not.toBeNull();
    expect(arg![1]).toMatch(DIGEST_REF);
    expect(dockerfile).not.toMatch(/^FROM node:/m);
    // L'utilisateur non privilégié est créé avec un UID fixe : les volumes
    // montés doivent lui appartenir sans dépendre d'un UID attribué au hasard.
    expect(dockerfile).toMatch(/useradd --system --uid 1001/);
    expect(dockerfile).toMatch(/^USER tempo$/m);
  });

  it('Compose consomme les références verrouillées, pas des étiquettes mobiles', () => {
    const compose = readFileSync(path.join(PACK, 'compose', 'docker-compose.yml'), 'utf8');
    expect(compose).toMatch(/image: \$\{TEMPO_PG_IMAGE\}/);
    expect(compose).toMatch(/image: \$\{TEMPO_CADDY_IMAGE\}/);
    expect(compose).not.toMatch(/image: postgres:/);
    expect(compose).not.toMatch(/image: caddy:/);
  });

  it('aucune base ni aucune application n’est publiée sur l’hôte', () => {
    for (const file of ['docker-compose.yml', 'docker-compose.test.yml']) {
      const compose = readFileSync(path.join(PACK, 'compose', file), 'utf8');
      // Les services de données et applicatifs ne doivent pas déclarer de « ports: ».
      const blocks = compose.split('\n  ').filter((block) => /^(postgres|tempo-prod|tempo-dev|tempo-staging|caddy):/.test(block));
      expect(blocks.length, file).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(block, `${file} publie un port`).not.toMatch(/^\s*ports:/m);
      }
    }
  });
});

// ── Caddy : ce que le parseur refusait ───────────────────────────────────────
describe('configuration Caddy', () => {
  it.each(['Caddyfile', 'Caddyfile.test'])('%s : tls reste au niveau du site', (file) => {
    const text = readFileSync(path.join(PACK, 'compose', 'caddy', file), 'utf8');
    const stack: string[] = [];
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const opens = (line.match(/{/g) ?? []).length;
      const closes = (line.match(/}/g) ?? []).length;
      const directive = line.split(/\s/)[0];
      // « tls » placée dans un handle fait échouer le démarrage du conteneur :
      // « directive 'tls' is not an ordered HTTP handler ». Elle n'a de sens
      // qu'à l'intérieur du bloc de site, jamais dans un « handle ».
      if (directive === 'tls') {
        expect(stack, `${file} : tls dans un bloc ${stack.join('/')}`).toHaveLength(1);
      }
      const net = opens - closes;
      if (net > 0) for (let index = 0; index < net; index += 1) stack.push(directive);
      for (let index = 0; index < -net; index += 1) stack.pop();
      expect(stack.length, `${file} : accolades déséquilibrées`).toBeGreaterThanOrEqual(0);
    }
    expect(stack).toHaveLength(0);
  });

  it('bloque l’API interne derrière le proxy', () => {
    const text = readFileSync(path.join(PACK, 'compose', 'caddy', 'Caddyfile'), 'utf8');
    expect(text).toMatch(/internal/);
    expect(text).toMatch(/respond[^;\n]*404/);
  });
});

// ── Amorce PostgreSQL : aucune exposition, aucun secret dans le chariot ──────
describe('scripts d’amorce PostgreSQL', () => {
  it.each([
    'compose/initdb/01-roles-databases.sh',
    'compose/initdb-test/01-roles-databases.sh',
  ])('%s reste sur la socket Unix et hors du chariot', (relative) => {
    const script = readFileSync(path.join(PACK, relative), 'utf8');
    expect(script).not.toMatch(/psql[^\n]*\s-h\s/);
    expect(script).not.toMatch(/pg_dump[^\n]*\s-h\s/);
    // Les mots de passe arrivent par stdin ou par environnement, jamais en
    // argument visible dans la table des processus.
    for (const line of script.split('\n')) {
      if (/-c\s/.test(line)) {
        expect(line, 'mot de passe dans un argument SQL').not.toMatch(/PASSWORD\s+'/i);
      }
    }
    expect(script).toMatch(/ON_ERROR_STOP=1/);
  });

  it('ne donne CREATEDB qu’au rôle d’amorce', () => {
    const script = readFileSync(path.join(PACK, 'compose', 'initdb', '01-roles-databases.sh'), 'utf8');
    const attributes = new Map<string, string>();
    for (const match of script.matchAll(/^create_role\s+(\S+)\s+"[^"]+"\s+(\S+)$/gm)) {
      attributes.set(match[1], match[2]);
    }
    // Le rôle servi aux applications ne doit jamais pouvoir créer une base.
    expect(attributes.get('tempo_operator')).toBe('NOCREATEDB');
    expect(attributes.get('tempo_prod')).toBe('NOCREATEDB');
    expect(attributes.get('tempo_dev')).toBe('NOCREATEDB');
    expect(attributes.get('tempo_staging')).toBe('NOCREATEDB');
    // Seul l'amorceur crée des bases, et il n'a ni SUPERUSER ni CREATEROLE.
    expect(attributes.get('tempo_bootstrap')).toBe('CREATEDB');
    expect(script).not.toMatch(/CREATE ROLE[^\n]*\bSUPERUSER\b/);
    expect(script).not.toMatch(/CREATE ROLE[^\n]*\bCREATEROLE\b/);
  });
});

// Les tests de construction/reproductibilité sont dans linux-release-package.test.ts.

// ── Le script d'installation doit rester appelable sans clavier ──────────────
describe('installateur non interactif', () => {
  it('refuse la racine et ses alias avant toute mutation système', () => {
    const owned = tempDir('tempo-state-boundary-');
    const rootMode = statSync('/').mode;
    try {
      const alias = path.join(owned, 'root-link');
      symlinkSync('/', alias);
      for (const value of ['/', '//', '/./', '/tmp/..', alias]) {
        const result = run('bash', [path.join(PACK, 'bin', 'install-tempo.sh'), '--state-dir', value, '--non-interactive']);
        expect(result.ok, value).toBe(false);
        expect(result.stderr, value).toMatch(/racine|remontée/);
        expect(statSync('/').mode).toBe(rootMode);
      }
    } finally { rmSync(owned, { recursive: true, force: true }); }
  });

  it('accepte --non-interactive et rejette une option inconnue', () => {
    const help = run('bash', [path.join(PACK, 'bin', 'install-tempo.sh'), '--help']);
    expect(help.stdout).toContain('--non-interactive');
    const bogus = run('bash', [path.join(PACK, 'bin', 'install-tempo.sh'), '--state-dir', tempDir('x-'), '--inconnu']);
    expect(bogus.ok).toBe(false);
    expect(bogus.stderr).toContain('Option inconnue');
  });

  it('tous les scripts d’exploitation sont syntaxiquement valides', () => {
    // La liste est lue sur le disque. Tant que les noms étaient recopiés à la
    // main, `bin/tempo-rollback.sh` et `lib/backup.sh` échappaient au contrôle :
    // un script ajouté au pack ne doit plus pouvoir passer inaperçu.
    const shellFiles = ['bin', 'lib'].flatMap((folder) =>
      readdirSync(path.join(PACK, folder), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
        .map((entry) => path.join(PACK, folder, entry.name)),
    );
    expect(shellFiles.length).toBeGreaterThanOrEqual(11);
    for (const file of shellFiles) {
      expect(run('bash', ['-n', file]).ok, path.basename(file)).toBe(true);
    }
  });
});

// ── Aucun secret dans la ligne de commande ───────────────────────────────────
// « ps », l'historique du shell et les journaux d'audit de l'hôte lisent argv :
// une URL de base, un jeton ou une clé qui y apparaît est considéré compromis.
describe('aucun secret en argument de commande', () => {
  const scripts = {
    install: readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8'),
    update: readFileSync(path.join(PACK, 'bin', 'tempo-update.sh'), 'utf8'),
    identityCheck: readFileSync(path.join(PACK, 'bin', 'tempo-identity-check.sh'), 'utf8'),
    identitySetup: readFileSync(path.join(PACK, 'bin', 'tempo-identity-setup.sh'), 'utf8'),
    bootstrap: readFileSync(path.join(PACK, 'bin', 'tempo-bootstrap.sh'), 'utf8'),
    common: readFileSync(path.join(PACK, 'lib', 'common.sh'), 'utf8'),
  };

  it('les migrations passent l’URL par l’environnement, jamais par argv', () => {
    expect(scripts.common).toMatch(/compose_run_operator\(\)/);
    expect(scripts.common).toMatch(/-e DATABASE_URL --entrypoint sh/);
    expect(scripts.install).toContain('compose_run_operator');
    expect(scripts.install).not.toMatch(/-c\s+"DATABASE_URL=/);
    // « -e NOM=VALEUR » exposerait la valeur dans argv ; seul le NOM circule.
    expect(scripts.update).toMatch(/-e DATABASE_URL\s/);
    expect(scripts.update).not.toMatch(/-e DATABASE_URL=/);
    expect(scripts.update).toContain('export DATABASE_URL=');
  });

  it('les mots de passe d’amorçage et les jetons ne sont jamais interpolés dans une commande', () => {
    for (const [name, body] of Object.entries(scripts)) {
      expect(body, name).not.toMatch(/-H ["']authorization: Bearer \$\{/);
      expect(body, name).not.toMatch(/-e (TEMPO_BOOTSTRAP_ADMIN_PASSWORD|TEMPO_IDENTITY_HOST_TOKEN)=/);
      expect(body, name).not.toMatch(/PGPASSWORD=/);
    }
    expect(scripts.bootstrap).toMatch(/-e TEMPO_BOOTSTRAP_ADMIN_PASSWORD \\/);
    expect(scripts.identitySetup).toMatch(/-e TEMPO_IDENTITY_HOST_TOKEN \\/);
  });

  it('l’entrée pgpass porte le même hôte que PGHOST', () => {
    // Une entrée « tempo-prod:… » alors que PGHOST=postgres ne matche jamais :
    // la sonde échouerait pour une raison sans rapport avec ce qu'elle vérifie.
    expect(scripts.identityCheck).toMatch(/printf '127\.0\.0\.1:5432:/);
    expect(scripts.identityCheck).not.toMatch(/printf 'tempo-prod:5432:/);
    expect(scripts.identityCheck).toContain('-e PGHOST=127.0.0.1');
  });

  it('dépose les fichiers privés avec l’UID du conteneur et les nettoie', () => {
    expect(scripts.common).toContain('copy_into_container()');
    expect(scripts.common).toMatch(/umask 077; install -m 600 \/dev\/stdin/);
    expect(scripts.common).toContain('remove_from_container()');
    // « compose cp » laisse un fichier root 0600, illisible par l'UID 1001/999.
    expect(scripts.identityCheck).not.toMatch(/compose cp .*pgpass/);
    expect(scripts.identityCheck).toContain('copy_into_container');
    expect(scripts.identityCheck).toMatch(/trap cleanup_probe EXIT/);
  });

  it('distingue la réponse de l’autorité interne du 404 du proxy public', () => {
    // Deux sondes distinctes, et DEUX SEULES : chacune construit exactement une
    // configuration curl. Compter le mot « get-status » serait un indicateur
    // fragile — il apparaît aussi dans les commentaires qui expliquent le
    // contrat, ce qui n'ajoute aucune sonde.
    expect((scripts.identityCheck.match(/printf 'url = /g) ?? []).length).toBe(2);
    // L'une frappe l'autorité sur la base configurée…
    expect(scripts.identityCheck).toMatch(/printf 'url = "%s\/identities\/get-status"/);
    // …l'autre frappe le proxy public sur le chemin complet.
    expect(scripts.identityCheck).toMatch(/printf 'url = "https:\/\/%s:443\/api\/internal\/identity\/identities\/get-status"/);
    expect(scripts.identityCheck).toMatch(/resolve = /);
    expect(scripts.identityCheck).toContain('le proxy publie la route interne');
  });

  it('sonde l’autorité sur la BASE configurée, sans jamais doubler le préfixe', () => {
    // Contrat du client (src/server/identity/authority.ts :: rawPost) : la valeur
    // configurée porte DÉJÀ /api/internal/identity. Une sonde qui rappellerait ce
    // préfixe sur la base produirait un chemin doublé et frapperait une route
    // inexistante — le 404 obtenu serait alors lu comme un succès.
    expect(scripts.identityCheck).toMatch(/printf 'url = "%s\/identities\/get-status"/);
    expect(scripts.identityCheck).not.toMatch(/%s\/api\/internal\/identity\/api\/internal\/identity/);
    // La base attendue est la base COMPLÈTE, préfixe inclus.
    expect(scripts.identityCheck).toContain('state_get authorityUrl');
    // Et le script la compare réellement, au lieu de laisser passer l'ancienne
    // valeur : sans cette comparaison, une configuration héritée resterait
    // silencieusement hors route.
    expect(scripts.identityCheck).toMatch(/URL de l'autorité autre que/);
    expect(scripts.identitySetup).toContain('state_get authorityUrl');
    expect(scripts.identitySetup).toMatch(/préfixe \/api\/internal\/identity fait partie de la valeur/);
  });

  it('résout le proxy en ADRESSE pour curl --resolve, jamais en nom de service', () => {
    // « --resolve host:port:proxy » est silencieux : curl attend une adresse.
    expect(scripts.identityCheck).not.toMatch(/resolve = "[^"]*:proxy"/);
    expect(scripts.identityCheck).toContain('instance_proxy_ip');
    expect(scripts.common).toContain('lookup("proxy", {family:4}');
    // L'échec de résolution ou d'exécution tue le script : aucune masque.
    expect(scripts.identityCheck).toContain('résolution du proxy impossible');
    expect(scripts.identityCheck).toContain('adresse IPv4 du proxy invalide');
    expect(scripts.identityCheck).not.toMatch(/curl --config \/tmp\/tempo-public-probe\.conf[^\n]*\|\| /);
    // Host et SNI restent ceux du site de l'exploitant ; le port visé est le 443
    // interne, indépendant du port externe choisi.
    expect(scripts.identityCheck).toMatch(/url = "https:\/\/%s:443\/api\/internal/);
    expect(scripts.identityCheck).toContain("le proxy n'est pas démarré");
  });

  it('sépare preuve préalable à publication et assertion après démarrage du proxy', () => {
    expect(scripts.identityCheck).toMatch(/--phase\) PHASE/);
    expect(scripts.identityCheck).toMatch(/case "\$PHASE" in/);
    expect(scripts.identityCheck).toMatch(/pre\)\s+prove_before_publication/);
    expect(scripts.identityCheck).toMatch(/post\)\s+assert_public_closure/);
    expect(scripts.identityCheck).toMatch(/all\)\s+prove_before_publication; assert_public_closure/);

    const install = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    const setup = readFileSync(path.join(PACK, 'bin', 'tempo-identity-setup.sh'), 'utf8');
    const setupAt = install.indexOf('tempo-identity-setup.sh');
    const proxyUpAt = install.indexOf('compose up -d proxy');
    const postAt = install.indexOf('--phase post');
    expect(setupAt).toBeGreaterThan(-1);
    expect(proxyUpAt).toBeGreaterThan(-1);
    expect(postAt).toBeGreaterThan(-1);
    // La preuve précède la publication ; l'assertion publique la suit.
    expect(setupAt).toBeLessThan(proxyUpAt);
    expect(postAt).toBeGreaterThan(proxyUpAt);
    // C'est la préparation d'autorité qui se limite à la preuve préalable.
    expect(setup).toContain('--phase pre');
    expect(setup).not.toMatch(/tempo-identity-check\.sh" --state-dir "\$TEMPO_STATE_DIR"\s*$/m);
    // Le contrôle de santé, lui, exige les deux preuves.
    const health = readFileSync(path.join(PACK, 'bin', 'tempo-health.sh'), 'utf8');
    expect(health).toMatch(/tempo-identity-check\.sh" --state-dir "\$TEMPO_STATE_DIR"\s*$/m);
  });
});

// ── Arborescence réelle de l'instance (lib/common.sh exécuté) ────────────────
// La génération est appelée TELLE QUE l'installateur l'appelle : une fixture
// qui recréerait les répertoires à la main cacherait le défaut de mode.
describe('arborescence créée par l’installateur réel', () => {
  function runLayout(target: string): Run {
    return run('bash', ['-c', `
      set -euo pipefail
      source '${PACK}/lib/common.sh'
      create_instance_layout "$1"
    `, 'harness', target]);
  }

  function mode(target: string, relative: string): number {
    return statSync(path.join(target, relative)).mode & 0o777;
  }

  it('rend les répertoires montés traversables par l’UID 999', () => {
    const target = path.join(tempDir('tempo-layout-'), 'state');
    const result = runLayout(target);
    expect(result.stderr).toBe('');
    expect(result.ok).toBe(true);
    // Montés dans un conteneur : PostgreSQL tourne en 999, Caddy en utilisateur
    // non privilégié. Un 0700 créé par l'utilisateur SSH casse l'initialisation.
    for (const mounted of ['initdb', 'initdb-test', 'caddy']) {
      expect(mode(target, mounted), mounted).toBe(0o755);
    }
    // Le reste reste privé.
    for (const privateDir of ['secrets', 'backups', 'receipts']) {
      expect(mode(target, privateDir), privateDir).toBe(0o700);
    }
    rmSync(target, { recursive: true, force: true });
  });

  it('corrige un répertoire monté laissé trop strict par une installation antérieure', () => {
    const target = path.join(tempDir('tempo-layout-'), 'state');
    expect(runLayout(target).ok).toBe(true);
    chmodSync(path.join(target, 'initdb'), 0o700);
    chmodSync(path.join(target, 'initdb-test'), 0o700);
    expect(runLayout(target).ok).toBe(true);
    expect(mode(target, 'initdb')).toBe(0o755);
    expect(mode(target, 'initdb-test')).toBe(0o755);
    rmSync(target, { recursive: true, force: true });
  });

  it('l’installateur n’emploie plus son propre install -d pour ces répertoires', () => {
    const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    expect(installer).toContain('create_instance_layout "$TEMPO_STATE_DIR"');
    expect(installer).not.toMatch(/install -d -m 0700[^\n]*initdb/);
  });

  it('le SQL de privilèges reste valide pour PostgreSQL 16', () => {
    const raw = readFileSync(path.join(PACK, 'sql', 'runtime-grants.sql'), 'utf8');
    // Les commentaires citent la syntaxe interdite pour l'expliquer : on les
    // retire avant de contrôler les instructions seules.
    const statements = raw.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    // « IN SCHEMA » est interdit avec GRANT/REVOKE ON SCHEMAS : c'est ce qui
    // faisait échouer l'installation réelle.
    expect(statements).not.toMatch(/IN SCHEMA\s+\w+\s*\n?\s*REVOKE CREATE ON SCHEMAS/);
    expect(statements).toMatch(/REVOKE CREATE ON SCHEMAS FROM :"runtime_role"/);
    // La protection n'est pas retirée pour autant.
    expect(statements).toContain('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    expect(statements).toContain('GRANT USAGE ON SCHEMA public TO :"runtime_role"');
    expect(statements).not.toMatch(/^\s*GRANT( ALL| CREATE)/mi);
  });
});

// ── L'image doit se suffire à elle-même hors réseau ─────────────────────────
// La migration tourne en UID 1001 dans un conteneur sans réseau : si le
// gestionnaire de paquets doit être retéléchargé, l'installation échoue avant
// même d'atteindre la base.
describe('autonomie de l’image d’exécution', () => {
  const dockerfile = readFileSync(path.join(PACK, 'Dockerfile'), 'utf8');
  const runner = dockerfile.slice(dockerfile.indexOf('FROM ${NODE_BASE} AS runner'));

  it('partage un cache Corepack épinglé et lisible par l’UID 1001', () => {
    expect(runner).toMatch(/ENV COREPACK_HOME=\/opt\/corepack/);
    expect(runner).toMatch(/corepack prepare "pnpm@\$\{TEMPO_PNPM_VERSION\}" --activate/);
    // Sans ce chmod, le cache préparé en root reste illisible pour l'utilisateur.
    expect(runner).toMatch(/chmod -R a\+rX "\$\{COREPACK_HOME\}"/);
  });

  it('ne coupe le réseau qu’APRÈS la préparation du gestionnaire de paquets', () => {
    // Poser COREPACK_ENABLE_NETWORK=0 avant « corepack prepare » fait échouer la
    // construction : le cache est encore vide et prepare doit télécharger pnpm.
    const homeAt = runner.indexOf('ENV COREPACK_HOME=/opt/corepack');
    const prepareAt = runner.indexOf('corepack prepare "pnpm@${TEMPO_PNPM_VERSION}" --activate');
    const offlineAt = runner.indexOf('ENV COREPACK_ENABLE_NETWORK=0');
    const selfTestAt = runner.indexOf('process.setuid(1001)');
    expect(homeAt).toBeGreaterThan(-1);
    expect(prepareAt).toBeGreaterThan(-1);
    expect(offlineAt).toBeGreaterThan(-1);
    expect(selfTestAt).toBeGreaterThan(-1);
    expect(homeAt).toBeLessThan(prepareAt);
    expect(offlineAt).toBeGreaterThan(prepareAt);
    expect(offlineAt).toBeLessThan(selfTestAt);
    // Une seule instruction de pose, et jamais avant la préparation.
    expect((runner.match(/^ENV COREPACK_ENABLE_NETWORK=0$/gm) ?? []).length).toBe(1);
  });

  it('vérifie à la construction le CLI réel, en UID 1001 et sans réseau', () => {
    expect(runner).toMatch(/process\.setuid\(1001\)/);
    expect(runner).toMatch(/process\.setgid\(1001\)/);
    expect(runner).toMatch(/execFileSync\("pnpm", \["--version"\]/);
    // C'est bien le chemin invoqué par l'installateur qui est testé.
    expect(runner).toMatch(/"pnpm", \["exec", "prisma", "migrate", "--help"\]/);
  });

  it('n’ajoute aucun réseau pour compenser une dépendance manquante', () => {
    const composeText = readFileSync(path.join(PACK, 'compose', 'docker-compose.yml'), 'utf8');
    expect(composeText).not.toMatch(/network_mode:\s*host/);
    expect(dockerfile).not.toMatch(/--network=host/);
    // Le harnais reste privé : le réseau coupé n'est pas relâché.
    const harness = readFileSync(path.join(ROOT, 'tests', 'integration', 'linux-deployment-package.test.ts'), 'utf8');
    expect(harness).not.toMatch(/network_mode:\s*host/);
  });
});

// ── Amorçage : première installation et relance ──────────────────────────────
describe('amorçage du premier accès', () => {
  const bootstrapLauncher = readFileSync(path.join(PACK, 'bin', 'tempo-bootstrap.sh'), 'utf8');
  const bootstrapScript = readFileSync(path.join(PACK, 'bootstrap', 'bootstrap-tenant.ts'), 'utf8');

  it('ne passe plus « admin » comme adresse électronique', () => {
    // bootstrap-tenant refuse tout ce qui n'est pas un courriel : le lanceur
    // échouait systématiquement sur DEV.
    expect(bootstrapLauncher).not.toMatch(/bootstrap_one dev\s+"?\$DEV_LOGIN/);
    expect(bootstrapLauncher).toMatch(/bootstrap_one dev\s+"dev-admin@\$\{ORGANIZATION\}\.lan"/);
    expect(bootstrapLauncher).toMatch(/bootstrap_one staging\s+"staging-admin@\$\{ORGANIZATION\}\.lan"/);
  });

  it('réutilise les noms d’administrateur saisis à l’installation', () => {
    expect(bootstrapLauncher).toContain('ADMIN_FIRST="$(state_get adminFirstName)"');
    expect(bootstrapLauncher).toContain('ADMIN_LAST="$(state_get adminLastName)"');
    expect(bootstrapLauncher).not.toMatch(/bootstrap_one prod\s+"\$ADMIN_EMAIL"\s+Administrateur Tempo/);
  });

  it('ne re-provisionne pas le compte admin local et ne fait tourner aucune session', () => {
    expect(bootstrapScript).toContain('DEV_ADMIN_SOURCE');

    // Le secret d'installation ne doit JAMAIS être comparé à l'empreinte du
    // compte : dès que l'exploitant change son mot de passe, une comparaison
    // rendrait toute relance de l'installateur impossible.
    expect(bootstrapScript).not.toMatch(/verifyPassword/);

    // provisionDevLocalAdmin REFAIT l'empreinte et SUPPRIME les sessions quand le
    // compte existe déjà (src/server/services/dev-admin.ts) : il n'est donc
    // appelé que dans la branche « compte absent ».
    const calls = bootstrapScript.match(/await provisionDevLocalAdmin\(/g) ?? [];
    expect(calls.length).toBe(1);
    const callIndex = bootstrapScript.indexOf('await provisionDevLocalAdmin(');
    const gateIndex = bootstrapScript.indexOf('if (!coherent)');
    expect(gateIndex, 'aucun contrôle de cohérence avant le provisionnement').toBeGreaterThan(-1);
    expect(gateIndex).toBeLessThan(callIndex);
    expect(bootstrapScript.slice(gateIndex, callIndex)).toMatch(/Aucune réparation automatique/);
  });

  it('borne l’élévation à un acteur technique marqué, révoqué même après échec', () => {
    // Le compte humain créé par l'amorçage n'est jamais super-administrateur.
    expect(bootstrapScript).toMatch(/isSuperAdmin: false,/);
    expect(bootstrapScript).not.toMatch(/isSuperAdmin: options\.environment === 'dev'/);

    // L'acteur est un compte marqué, SANS empreinte : sans mot de passe, aucune
    // session possible (src/server/auth.ts:500), même pendant l'élévation.
    expect(bootstrapScript).toMatch(/const BOOTSTRAP_ACTOR_SOURCE = '[a-z-]+'/);
    expect(bootstrapScript).toMatch(/passwordHash: null,/);
    expect(bootstrapScript).toMatch(/\.invalid/);

    // La révocation n'est pas confiée à un finally qui masquerait l'erreur, ni à
    // la seule voie heureuse : elle s'exécute avant la re-throw de l'erreur
    // d'origine, donc sur les deux chemins.
    const revokeIndex = bootstrapScript.indexOf('await revokeBootstrapActor(');
    const rethrowIndex = bootstrapScript.indexOf('if (provisioningError) throw provisioningError;');
    expect(revokeIndex, 'aucune révocation de l’acteur').toBeGreaterThan(-1);
    expect(rethrowIndex, 'l’erreur de provisionnement doit être conservée').toBeGreaterThan(revokeIndex);
    expect(bootstrapScript).toMatch(/let provisioningError: unknown;/);
    expect(bootstrapScript).toMatch(/provisioningError = error;/);

    // Un échec de révocation est une ERREUR, jamais un code de sortie à zéro.
    expect(bootstrapScript).toMatch(/if \(revoked\.count !== 1\)\s*\{\s*fail\(/);
    expect(bootstrapScript).toMatch(/if \(raised\.count !== 1\)\s*\{\s*fail\(/);

    // Bornes de la révocation : marque + organisation + identifiant ensemble.
    const revokeStart = bootstrapScript.indexOf('const revoked = await db.user.updateMany');
    const revoke = bootstrapScript.slice(
      revokeStart,
      bootstrapScript.indexOf('data: { isSuperAdmin: false, status: \'DISABLED\', deletedAt: new Date() }', revokeStart),
    );
    expect(revokeStart, 'aucune révocation de l’acteur').toBeGreaterThan(-1);
    for (const bound of ['id: actorId', 'organizationId', 'identitySource: BOOTSTRAP_ACTOR_SOURCE']) {
      expect(revoke, `révocation non bornée : ${bound}`).toContain(bound);
    }

    // Reprise après arrêt brutal : tout acteur marqué encore élevé est ramené à
    // l'état non privilégié AVANT toute décision, et l'acteur est réutilisé.
    expect(bootstrapScript).toMatch(/recoverStaleActors\(db, organizationId\)/);
    expect(bootstrapScript).toMatch(/identitySource: BOOTSTRAP_ACTOR_SOURCE, isSuperAdmin: true \},\s*data: \{ isSuperAdmin: false, status: 'DISABLED', deletedAt: new Date\(\) \}/);
    expect(bootstrapScript).toMatch(/l’acteur d’amorçage marqué n’a pas pu être réactivé/);

    // Contrôle des invariants AVANT élévation : une ligne marquée qui porte une
    // empreinte ou un rattachement au magasin n'est pas réactivée. Sans ce garde,
    // une ligne marquée devenue authentifiable redeviendrait un acteur SU.
    const gate = bootstrapScript.indexOf('existing.passwordHash !== null || existing.identitySubjectId !== null');
    expect(gate, 'aucun contrôle d’inviolabilité de l’acteur avant élévation').toBeGreaterThan(-1);
    const raise = bootstrapScript.indexOf('const raised = await db.user.updateMany');
    expect(gate, 'le contrôle s’exécute après l’élévation').toBeLessThan(raise);
    expect(bootstrapScript.slice(gate, raise)).toMatch(/élévation refusée/);

    // Le client Prisma est déconnecté sur tous les chemins, y compris en erreur.
    expect(bootstrapScript).toMatch(/\}\s*finally\s*\{\s*await db\.\$disconnect\(\);/);

    // fail() ne doit jamais court-circuiter la révocation par un exit immédiat.
    // Seules les APPELS sont visés, pas le mot cité dans un commentaire.
    expect(bootstrapScript).not.toMatch(/^\s*process\.exit\(/m);
    expect(bootstrapScript).toMatch(/throw new BootstrapError\(message\)/);

    // Preuve de fin : aucun acteur marqué privilégié, compte dédié présent, et
    // aucun compte humain élevé.
    expect(bootstrapScript).toMatch(/if \(privilegedActors !== 0\)\s*\{\s*fail\(/);
    expect(bootstrapScript).toMatch(/if \(dedicated !== 1\)\s*\{\s*fail\(/);
    expect(bootstrapScript).toMatch(/if \(humanAdmin\?\.isSuperAdmin\)/);
  });

  it('la sonde du compte local passe par le produit et ne fuit aucun secret', () => {
    const probe = readFileSync(path.join(PACK, 'bootstrap', 'probe-dev-admin.ts'), 'utf8');

    // Le changement de mot de passe est fait par le SERVICE du produit, pas par
    // une écriture directe de l'empreinte : la sonde ne peut pas fabriquer un
    // état que l'application refuserait.
    expect(probe).toMatch(/from '@\/server\/services\/identity-admin'/);
    expect(probe).toContain('changeAccountPasswordWithProof');
    expect(probe).not.toMatch(/data:\s*\{\s*passwordHash/);

    // La garde du produit s'applique, et la garde de test s'AJOUTE à elle —
    // avant toute ouverture de connexion, donc avant toute lecture ou écriture.
    expect(probe).toContain('assertEnvironmentDatabase');
    expect(probe).toContain('assertTestOnlyTarget');
    const guardIndex = probe.indexOf('assertTestOnlyTarget(connectionString');
    const clientIndex = probe.indexOf('new PrismaClient(');
    expect(guardIndex, 'la garde de test n’est pas appliquée').toBeGreaterThan(-1);
    expect(clientIndex, 'aucune ouverture de connexion').toBeGreaterThan(-1);
    expect(guardIndex).toBeLessThan(clientIndex);

    // Les mots de passe viennent de l'environnement ; argv ne transporte que
    // --mode, dont la valeur est une énumération fermée.
    expect(probe).toMatch(/process\.env\.TEMPO_PROBE_NEW_PASSWORD/);
    expect(probe).toMatch(/process\.env\.TEMPO_PROBE_CURRENT_PASSWORD/);
    expect(probe).toMatch(/argv\.indexOf\('--mode'\)/);
    expect(probe).not.toMatch(/process\.argv\.(slice\(2\)\.)?\w*\[[^\]]*\]\s*(===|:)\s*'.*password/i);

    // L'empreinte ne sort jamais : elle est réduite à un identifiant de
    // comparaison avant d'être affichée.
    expect(probe).toMatch(/fingerprint\(user\.passwordHash\)/);
    const printed = probe.match(/console\.log\(JSON\.stringify\(\{[\s\S]*?\}\)\)/g) ?? [];
    expect(printed.length).toBeGreaterThan(0);
    for (const block of printed) {
      // L'empreinte n'est jamais rendue brute : elle n'apparaît que passée par
      // fingerprint(), jamais comme valeur d'une clé affichée.
      expect(block, 'une empreinte de mot de passe sortirait sur stdout').not.toMatch(/passwordHash\s*[,:]/);
      expect(block.replace(/fingerprint\(user\.passwordHash\)/g, '')).not.toContain('passwordHash');
    }
  });

  it('l’identité de l’instance conserve les noms d’administrateur', () => {
    const dir = tempDir('tempo-state-names-');
    const out = path.join(dir, 'state.json');
    expect(run('node', [STATE_VALIDATOR, 'init', out, INSTANCE_ID, ...initArguments({
      adminFirstName: 'Administratrice',
      adminLastName: "Delacroix-Fer",
    })]).ok).toBe(true);
    const state = JSON.parse(readFileSync(out, 'utf8')) as { adminFirstName: string; adminLastName: string };
    expect(state.adminFirstName).toBe('Administratrice');
    expect(state.adminLastName).toBe("Delacroix-Fer");
    rmSync(dir, { recursive: true, force: true });
  });
});

// ── Garde de cible de base : la garde du PRODUIT, pas sa copie ───────────────
describe('garde de cible de base du produit', () => {
  it('accepte la loopback *_test en dev et refuse les cibles hors profil', async () => {
    const { assertEnvironmentDatabase, DatabaseTargetError } = await import('@/server/domain/database-target');
    expect(() => assertEnvironmentDatabase('postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'dev')).not.toThrow();
    const refused = [
      ['postgresql://u:x@127.0.0.1:5432/tempo_prod', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'prod'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_staging', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'staging'],
    ] as const;
    for (const [url, env] of refused) {
      expect(() => assertEnvironmentDatabase(url, env), `${url} sous ${env}`).toThrow(DatabaseTargetError);
    }
  });

  it('le script du pack importe le garde, il ne le réécrit pas', () => {
    const checker = readFileSync(path.join(PACK, 'bootstrap', 'check-db-target.ts'), 'utf8');
    expect(checker).toContain("from '@/server/domain/database-target'");
    expect(checker).toContain('assertEnvironmentDatabase(');
    expect(checker).not.toMatch(/endsWith\('_test'\)/);
  });
});

// ── Garde réservée aux outils de test : plus étroite que celle du produit ─────
// assertEnvironmentDatabase ne regarde PAS l'hôte et accepte une base servie
// légitime (src/server/domain/database-target.ts:43-69). Une sonde de harnais
// n'a rien à faire sur une instance réelle : la garde du pack doit donc être
// STRICTEMENT plus sélective, et l'être sans ouvrir de connexion.
describe('garde de test réservée du pack Linux', () => {
  const guardModule = () => import('../../deploy/linux/bootstrap/guard-test-only');

  it('accepte la seule cible de test admise', async () => {
    const { assertTestOnlyTarget } = await guardModule();
    expect(() => assertTestOnlyTarget('postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'dev')).not.toThrow();
    expect(() => assertTestOnlyTarget('postgresql://u:x@localhost:5432/tempo_prod_test', 'dev')).not.toThrow();
    expect(() => assertTestOnlyTarget('postgresql://u:x@[::1]:5432/tempo_staging_test?schema=public', 'dev')).not.toThrow();
  });

  it('refuse ce que la garde du produit accepte', async () => {
    const { assertTestOnlyTarget, TestOnlyTargetError } = await guardModule();
    const { assertEnvironmentDatabase } = await import('@/server/domain/database-target');

    const ACCEPTED_BY_PRODUCT = [
      // Base servie : légitime pour l'application, jamais pour la sonde.
      ['postgresql://u:x@db.interne:5432/tempo_dev_test', 'dev'],
      ['postgresql://u:x@postgres.prod.example:5432/tempo_prod', 'prod'],
      // Base locale réelle (non jetable) : admise en dev par le produit.
      ['postgresql://u:x@127.0.0.1:5432/tempo', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev', 'dev'],
    ] as const;

    for (const [url, env] of ACCEPTED_BY_PRODUCT) {
      // Contrôle de divergence : si le produit refusait déjà, le test ci-dessous
      // ne prouverait rien sur la garde du pack.
      expect(() => assertEnvironmentDatabase(url, env), `la garde produit refusait ${url} sous ${env}`).not.toThrow();
      expect(() => assertTestOnlyTarget(url, env), `${url} sous ${env} aurait dû être refusé`).toThrow(TestOnlyTargetError);
    }

    // Les deux gardes refusent, sans que l'une se repose sur l'autre.
    const REFUSED_BY_BOTH = [
      ['postgresql://u:x@127.0.0.1:5432/tempo_prod_test', 'prod'],
      ['postgresql://u:x@db.interne:5432/tempo_dev_test', 'staging'],
    ] as const;
    for (const [url, env] of REFUSED_BY_BOTH) {
      expect(() => assertEnvironmentDatabase(url, env), `${url} sous ${env}`).toThrow();
      expect(() => assertTestOnlyTarget(url, env), `${url} sous ${env}`).toThrow(TestOnlyTargetError);
    }
  });

  it('refuse une entrée inutilisable sans jamais se connecter', async () => {
    const { assertTestOnlyTarget, TestOnlyTargetError } = await guardModule();
    const bad = [
      [undefined, 'dev'],
      ['', 'dev'],
      ['pas une url', 'dev'],
      ['mysql://u:x@127.0.0.1:3306/tempo_dev_test', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev_test', undefined],
    ] as const;
    for (const [url, env] of bad) {
      expect(() => assertTestOnlyTarget(url, env), `${String(url)} sous ${String(env)}`).toThrow(TestOnlyTargetError);
    }

    // Aucune connexion, aucun réseau : le module est pur.
    const source = readFileSync(path.join(PACK, 'bootstrap', 'guard-test-only.ts'), 'utf8');
    expect(source).not.toMatch(/from 'node:net'|from 'node:dns'|from 'pg'|PrismaClient|createConnection/);
    expect(source).not.toMatch(/^import /m);
  });
});


describe('profil jetable borné et état de release atomique', () => {
  const profile = { profile: 'disposable-test', lanHost: 'tempo.test', lanBind: '127.0.0.1', httpsPort: '443', httpPort: '80', authorityUrl: 'http://127.0.0.1:3010/api/internal/identity' };
  it('refuse toute publication ou autorité distante dans le profil jetable', () => {
    expect(initState({ ...profile, lanBind: '0.0.0.0' }).result.ok).toBe(false);
    expect(initState({ ...profile, authorityUrl: 'http://tempo-prod:3000/api/internal/identity' }).result.ok).toBe(false);
    expect(initState(profile).result.ok).toBe(true);
  });
  it('mappe tous les rôles logiques sur des bases _test et des runtimes dev', () => {
    const { file, dir, result } = initState(profile);
    expect(result.ok).toBe(true);
    const mapped = run('bash', ['-c', `source '${PACK}/lib/common.sh'; TEMPO_STATE_DIR='${dir}'; state_export; for item in prod dev staging; do printf '%s %s %s %s\\n' "$(instance_db "$item")" "$(instance_service "$item")" "$(instance_runtime_env "$item")" "$(instance_db_host)"; done`]);
    expect(mapped.ok).toBe(true);
    expect(mapped.stdout.trim().split('\n')).toEqual(['tempo_prod_test tempo-prod dev 127.0.0.1', 'tempo_dev_test tempo-dev dev 127.0.0.1', 'tempo_staging_test tempo-staging dev 127.0.0.1']);
    const previous = readFileSync(file, 'utf8');
    expect(run('node', [STATE_VALIDATOR, 'set', file, 'profile', 'standard']).ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(previous);
  });
  it('remplace une release complète et refuse atomiquement une combinaison invalide', () => {
    const { file, dir } = initState();
    const release = { ...JSON.parse(readFileSync(file, 'utf8')).release, version: 'candidate-2', sourceSha: 'c'.repeat(40), image: 'tempo:candidate-2' };
    const replacement = path.join(dir, 'release.json');
    writeFileSync(replacement, JSON.stringify(release), { mode: 0o600 });
    expect(run('node', [STATE_VALIDATOR, 'release-replace', file, replacement]).ok).toBe(true);
    const previous = readFileSync(file, 'utf8');
    writeFileSync(replacement, JSON.stringify({ ...release, postgresImage: 'postgres:latest' }));
    expect(run('node', [STATE_VALIDATOR, 'release-replace', file, replacement]).ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(previous);
  });
  it('rend les connexions et amonts loopback sans modifier la politique identité', () => {
    const dir = fixtureStateDir();
    expect(renderAll(dir, { TEMPO_PROFILE: 'disposable-test', TEMPO_LAN_HOST: 'tempo.test', TEMPO_HTTPS_PORT: '443', TEMPO_HTTP_PORT: '80', TEMPO_AUTHORITY_URL: profile.authorityUrl }).ok).toBe(true);
    for (const env of ['prod', 'dev', 'staging']) {
      const values = readEnvFile(dir, `env.${env}`);
      const url = new URL(values.get('DATABASE_URL')!);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.pathname).toBe(`/tempo_${env}_test`);
      expect(values.get('TEMPO_ENV')).toBe('dev');
    }
    expect(readEnvFile(dir, 'env.prod').get('TEMPO_IDENTITY_AUTHORITY_HOST')).toBe('1');
    expect(readEnvFile(dir, 'env.dev').get('TEMPO_IDENTITY_HOST_TOKEN')).toBe('');
    expect(readEnvFile(dir, 'env.staging').get('TEMPO_IDENTITY_AUTHORITY')).toBe('local');
  });
});

describe('accès Docker utilisable sans modification des permissions', () => {
  function probe(overrides: Record<string, string> = {}) {
    const dir = tempDir('tempo-docker-access-');
    const calls = path.join(dir, 'calls');
    const result = run('bash', ['-c', `
      source '${PACK}/lib/common.sh'
      unset DOCKER_HOST DOCKER_CONTEXT
      docker() {
        printf 'docker:%s\\n' "$*" >> "$CALLS"
        case "$1" in
          context) printf '%s\\n' "$MOCK_ENDPOINT" ;;
          info) [[ "$MOCK_USABLE" == 1 ]] ;;
          *) return 90 ;;
        esac
      }
      systemctl() {
        printf 'systemctl:%s\\n' "$*" >> "$CALLS"
        [[ "$1" == is-active ]] || return 91
        printf '%s\\n' "$MOCK_SERVICE"
        [[ "$MOCK_SERVICE" == active ]]
      }
      tempo_systemd_available() { [[ "$MOCK_SYSTEMD" == 1 ]]; }
      id() { printf '%s\\n' "$MOCK_UID"; }
      priv() {
        printf 'priv:%s\\n' "$*" >> "$CALLS"
        if [[ "$1 $2" == 'systemctl start' ]]; then
          [[ "$MOCK_START" == 1 ]] || return 92
          MOCK_USABLE="$MOCK_AFTER_START"
          return 0
        fi
        [[ "$1" == docker && "$MOCK_PRIVILEGED" == 1 ]]
      }
      ensure_docker_access
      printf 'reexec=%s\\n' "$TEMPO_DOCKER_REEXEC"
      [[ "$TEMPO_DOCKER_REEXEC" != 1 ]] || printf 'endpoint=%s\\n' "$TEMPO_DOCKER_ENDPOINT"
    `], { env: { CALLS: calls, MOCK_ENDPOINT: 'unix:///var/run/docker.sock', MOCK_USABLE: '0', MOCK_SERVICE: 'active', MOCK_SYSTEMD: '1', MOCK_UID: '1000', MOCK_START: '1', MOCK_AFTER_START: '0', MOCK_PRIVILEGED: '1', ...overrides } });
    const observed = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
    rmSync(dir, { recursive: true, force: true });
    return { ...result, calls: observed };
  }

  it('ne démarre rien et ne demande pas sudo lorsque Docker fonctionne déjà', () => {
    const result = probe({ MOCK_USABLE: '1' });
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('reexec=0');
    expect(result.calls.some((line) => line.startsWith('priv:') || line.startsWith('systemctl:'))).toBe(false);
  });
  it('démarre seulement le daemon réellement arrêté puis réessaie le client normal', () => {
    const result = probe({ MOCK_SERVICE: 'inactive', MOCK_AFTER_START: '1' });
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('reexec=0');
    expect(result.calls.filter((line) => line === 'priv:systemctl start docker.service')).toHaveLength(1);
    expect(result.calls.some((line) => line.startsWith('priv:docker'))).toBe(false);
  });
  it('demande une réexécution entière sous sudo pour une socket active inaccessible au compte', () => {
    const result = probe();
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('reexec=1');
    expect(result.stdout).toContain('endpoint=unix:///var/run/docker.sock');
    expect(result.calls.some((line) => line.startsWith('priv:docker --host unix:///var/run/docker.sock info'))).toBe(true);
    expect(result.calls.some((line) => /(?:start|restart) docker\.service/.test(line))).toBe(false);
  });
  it('refuse la poursuite si sudo ne peut pas joindre le daemon', () => {
    const result = probe({ MOCK_PRIVILEGED: '0' });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('Docker reste inaccessible');
    expect(result.calls.some((line) => /chmod|usermod|groupadd/.test(line))).toBe(false);
  });
  it('ne démarre pas un service en transition et ne substitue pas un daemon rootless', () => {
    const cas: Record<string, string>[] = [
      { MOCK_SERVICE: 'activating' },
      { MOCK_ENDPOINT: 'unix:///run/user/1000/docker.sock' },
    ];
    for (const options of cas) {
      const result = probe(options);
      expect(result.ok).toBe(false);
      expect(result.calls.some((line) => line.startsWith('priv:'))).toBe(false);
    }
  });
  it('ne manipule aucun service lorsque systemd est absent et le daemon ne répond pas', () => {
    const result = probe({ MOCK_SYSTEMD: '0', MOCK_UID: '0' });
    expect(result.ok).toBe(false);
    expect(result.calls.some((line) => line.startsWith('systemctl:') || line.startsWith('priv:systemctl'))).toBe(false);
  });
  it('refuse un contexte distant sans tenter une opération sur un service local', () => {
    const result = probe({ MOCK_ENDPOINT: 'tcp://remote.invalid:2376', MOCK_USABLE: '1' });
    expect(result.ok).toBe(false);
    expect(result.calls.some((line) => line.startsWith('priv:') || line.startsWith('systemctl:') || line.startsWith('docker:info'))).toBe(false);
  });
  it('ne fait traverser sudo que des variables non secrets, arguments d’origine préservés', () => {
    // La reprise sous sudo réexécute l'installateur avec ses arguments d'origine :
    // si une valeur secrète venait un jour à se glisser dans une option ou dans
    // une affectation d'environnement de cette ligne, « ps » et les journaux
    // d'audit de l'hôte la liraient. Le périmètre est donc fermé par test.
    const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    const start = installer.indexOf('if (( TEMPO_DOCKER_REEXEC ))');
    expect(start).toBeGreaterThan(-1);
    const block = installer.slice(start, installer.indexOf('# ── 2.', start));
    expect(block).toContain('exec sudo');
    expect(block).toContain('"${ORIGINAL_ARGS[@]}"');
    const assignments = [...block.matchAll(/"([A-Z][A-Z_]+)=/g)].map((match) => match[1]).sort();
    // TEMPO_OFFLINE_DIR est le chemin du paquet hors ligne extrait : ni secret,
    // ni donnée d'instance — sans lui, la reprise sous sudo tenterait Internet.
    expect(assignments).toEqual(['DOCKER_HOST', 'TEMPO_ALLOW_DISPOSABLE_TEST', 'TEMPO_OFFLINE_DIR']);
    expect(block).not.toMatch(/PASSWORD|TOKEN|SECRET|_KEY|BEGIN (RSA|OPENSSH) PRIVATE KEY/);
  });
});

// ── Prénom et nom de l'administrateur : exécution réelle, sous les locales jouées ─
// L'installateur s'arrêtait avant l'état et les conteneurs sur « Admin » comme
// sur « Élodie » : sa copie bash du motif « [A-Za-zÀ-ÿ' -] » sortait en erreur de
// regex (statut 2) en C.UTF-8 comme en en_US.UTF-8, alors qu'elle passait en C
// (LINUX-CYCLE16-NAME-VALIDATION-DIAGNOSIS.json). Ces tests ne cherchent donc
// aucun texte de regex : ils exécutent la commande réelle de l'installateur, et
// le bloc réel de l'installateur, sous les locales que l'OS fournit vraiment.
describe('validation du prénom et du nom de l’administrateur', () => {
  const PROBED = ['Admin', 'Validation', 'Élodie', "O'Connor", 'Anne-Marie'];
  const REJECTED = [
    '', '   ', 'a'.repeat(61), 'Admin2', 'Admin;', 'Admin`id`', 'Admin$(id)',
    'Admin\nx', 'Admin\tx', 'Admin"', 'Admin\\', '../../etc/passwd', 'Admin|ls',
    'Admin&&ls', '-rf', 'Admin\x01x',
    // « × » (U+00D7) et « ÷ » (U+00F7) tombent dans l'intervalle « À-ÿ » mais ne
    // sont pas des lettres : le contrat annoncé les exclut, la règle doit les
    // exclure aussi.
    '×', '÷', 'Admin×', 'Admin÷', '×Admin',
  ];

  function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  // Une locale inexistante est silencieusement remplacée par « C » par la libc :
  // la vérifier par son charmap évite de faire croire qu'un cas UTF-8 a été joué.
  function localeActuallyActive(name: string): boolean {
    const probe = run('bash', ['-c', 'locale charmap'], { env: { LC_ALL: name } });
    if (!probe.ok) return false;
    const charmap = probe.stdout.trim().toUpperCase();
    if (name === 'C' || name === 'POSIX') return charmap.includes('ANSI_X3.4') || charmap.includes('US-ASCII');
    return charmap.includes('UTF-8');
  }

  const LOCALES = ['C', 'POSIX', 'C.UTF-8', 'en_US.UTF-8', 'fr_FR.UTF-8'].filter(localeActuallyActive);

  function check(value: string, locale: string): Run {
    return run(process.execPath, [STATE_VALIDATOR, 'check-person-name', value], { env: { LC_ALL: locale } });
  }

  it('exécute réellement au moins une locale UTF-8, sinon le dit', () => {
    const utf8 = LOCALES.filter((name) => name !== 'C' && name !== 'POSIX');
    // Pas de faux succès : sans locale UTF-8 sur cette machine, ce test échoue
    // et le rapport le signale, au lieu de compter « C » pour du UTF-8.
    expect(utf8.length, `aucune locale UTF-8 disponible (jouées : ${LOCALES.join(', ') || 'aucune'})`).toBeGreaterThan(0);
  });

  it.each(PROBED)('accepte %s sous chaque locale réellement disponible', (value) => {
    expect(LOCALES.length, 'aucune locale testable sur cette machine').toBeGreaterThan(0);
    for (const locale of LOCALES) {
      const result = check(value, locale);
      expect(result.status, `« ${value} » refusé sous ${locale} : ${result.stderr}`).toBe(0);
    }
  });

  it.each(REJECTED)('refuse %o et ne recopie jamais la valeur refusée', (value) => {
    for (const locale of LOCALES) {
      const result = check(value, locale);
      expect(result.status, `« ${JSON.stringify(value)} » accepté sous ${locale}`).not.toBe(0);
      // Le diagnostic décrit la forme attendue. L'assertion est sautée pour la
      // chaîne vide : toute chaîne « contient » le vide, l'affirmation serait
      // vraie sans rien prouver.
      if (value.length > 0) expect(result.stderr).not.toContain(value);
    }
  });

  it('refuse une valeur réduite à du blanc, qui n’identifie personne', () => {
    for (const blank of [' ', '   ', ' - ', " ' "]) {
      expect(check(blank, 'C').status, `« ${JSON.stringify(blank)} » accepté`).not.toBe(0);
    }
  });

  // L'intervalle « À-ÿ » n'est pas un intervalle de lettres : il contient deux
  // signes, × (U+00D7) et ÷ (U+00F7). Les exclure ne doit rien retirer autour :
  // les voisins immédiats de chaque borne restent acceptés, ce qui prouve que la
  // règle a été corrigée et non rétrécie au hasard.
  it('exclut × et ÷ sans rien retirer aux lettres voisines', () => {
    for (const sign of ['\u00D7', '\u00F7']) {
      expect(check(sign, 'C').status, `« ${sign} » accepté comme lettre`).not.toBe(0);
      expect(check(`Élodie${sign}`, 'C.UTF-8').status).not.toBe(0);
    }
    // Voisins immédiats : Ö D6, × D7, Ø D8 … ö F6, ÷ F7, ø F8.
    for (const letter of ['Ö', 'Ø', 'ö', 'ø', 'À', 'ÿ', 'É', 'ü']) {
      expect(check(`Élodie${letter}`, 'C.UTF-8').status, `« Élodie${letter} » refusé`).toBe(0);
    }
    // Le contrat annoncé reste tenu : accents, trait d’union, apostrophe, limite 60.
    expect(check('Élodie-Anne', 'C.UTF-8').status).toBe(0);
    expect(check("O’Connor".replace('’', "'"), 'C.UTF-8').status).toBe(0);
    expect(check('a'.repeat(60), 'C.UTF-8').status).toBe(0);
    expect(check('a'.repeat(61), 'C.UTF-8').status).not.toBe(0);
  });

  // Le bloc réellement exécuté par l'installateur, pas une relecture de son texte.
  function installerNameCheck(first: string, last: string, locale: string): Run {
    const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    const start = installer.indexOf('ADMIN_FIRST="${ADMIN_FIRST:-Administrateur}"');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = installer.indexOf('INSTANCE_ID=', start);
    expect(end).toBeGreaterThan(start);
    const block = installer.slice(start, end);
    expect(block).toContain('check-person-name');
    const script = [
      `source ${shellQuote(path.join(PACK, 'lib', 'common.sh'))}`, // pose set -Eeuo pipefail et die
      `HERE=${shellQuote(path.join(PACK, 'bin'))}`,
      `ADMIN_FIRST=${shellQuote(first)}`,
      `ADMIN_LAST=${shellQuote(last)}`,
      block,
      'printf ok',
    ].join('\n');
    return run('bash', ['-c', script], { env: { LC_ALL: locale } });
  }

  it('laisse passer les valeurs de root à travers le bloc réel de l’installateur', () => {
    for (const locale of LOCALES) {
      const result = installerNameCheck('Élodie', "O'Connor", locale);
      expect(result.status, `${locale} : ${result.stderr}`).toBe(0);
      expect(result.stdout).toBe('ok');
    }
  });

  it('arrête l’installateur sur une injection, sans l’exécuter', () => {
    const marker = `tempo-injection-${process.pid}`;
    const payloads = [
      `Admin; touch /tmp/${marker}a`,
      `Admin$(touch /tmp/${marker}b)`,
      `Admin\`touch /tmp/${marker}c\``,
      `Admin && touch /tmp/${marker}d`,
    ];
    for (const payload of payloads) {
      const result = installerNameCheck(payload, 'Tempo', LOCALES[0] ?? 'C');
      expect(result.status, `« ${payload} » a traversé la validation`).not.toBe(0);
      expect(result.stdout).not.toBe('ok');
    }
    for (const suffix of ['a', 'b', 'c', 'd']) {
      expect(existsSync(`/tmp/${marker}${suffix}`), `commande injectée exécutée : ${suffix}`).toBe(false);
    }
  });

  it('ne laisse passer aucune valeur que le validateur d’état refuserait', () => {
    // Le défaut de cette passe était une divergence entre la règle de l'installateur
    // et celle de l'état : l'une acceptait, l'autre non — ou, ici, la copie bash
    // refusait ce que les deux autres acceptaient. Les commandes sont jouées
    // l'une après l'autre sur les mêmes valeurs.
    for (const [first, last] of [
      ['Élodie', "O'Connor"],
      ['Anne-Marie', 'Validation'],
      ['Administrateur', 'Tempo'],
    ]) {
      expect(installerNameCheck(first, last, 'C.UTF-8').status, `« ${first} ${last} » refusé par l’installateur`).toBe(0);
      const { result } = initState({ adminFirstName: first, adminLastName: last });
      expect(result.status, `« ${first} ${last} » refusé par l’état : ${result.stderr}`).toBe(0);
    }
  });
});

// ── Adresse servie aux clients : IPv4 ou nom d'hôte, tranché sans devinette ───
// Le profil jetable impose « tempo.test » et ne passe donc JAMAIS par cette
// branche : elle n'est empruntée que par l'installation standard, celle d'une VM.
// Mesuré par root sur le bloc réel de l'archive e3f2437
// (LINUX-REVIEW21-HOST-VALIDATION-PROOF.json) : l'ancienne discrimination
// acceptait « web1.dc2.rack3.lab4.example », refusait « 1.2.3.4.5 », mais
// acceptait à tort « 1.2.3 » — ni IPv4 ni nom recevable — et l'installateur
// publiait « https://1.2.3 ». Les deux premiers cas sont rejoués ici comme
// non-régression : la correction ne doit casser ni les noms à chiffres ni les
// refus déjà corrects.
describe('discrimination IPv4 / nom d’hôte de l’installateur', () => {
  function quote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  // Le bloc réellement exécuté par install-tempo.sh, extrait et joué — pas une
  // relecture de son texte, qui ne prouverait rien sur le shell.
  function installerLanHostCheck(value: string): Run {
    const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
    const start = installer.indexOf('  case "$LAN_HOST" in');
    expect(start, 'bloc de validation LAN introuvable dans l’installateur').toBeGreaterThanOrEqual(0);
    const end = installer.indexOf('  validate_bind "$LAN_BIND"', start);
    expect(end, 'fin du bloc de validation LAN introuvable').toBeGreaterThan(start);
    const block = installer.slice(start, end);
    // Le bloc doit contenir les deux validateurs : sans l'un des deux, le test
    // tournerait sur un extrait vide et passerait pour rien.
    expect(block).toContain('validate_ipv4');
    expect(block).toContain('validate_hostname');
    const script = [
      `source ${quote(path.join(PACK, 'lib', 'common.sh'))}`,
      `LAN_HOST=${quote(value)}`,
      block,
      'printf ok',
    ].join('\n');
    return run('bash', ['-c', script]);
  }

  it('accepte une IPv4 et un nom d’hôte, y compris chiffré et à plusieurs domaines', () => {
    for (const value of ['192.168.1.50', '10.0.0.7', 'tempo.lan', 'tempo-1.lan',
      'web1.dc2.rack3.lab4.example', 'tempo', 'srv-01.bureau.local']) {
      const result = installerLanHostCheck(value);
      expect(result.status, `« ${value} » refusé : ${result.stderr.trim()}`).toBe(0);
      expect(result.stdout).toBe('ok');
    }
  });

  it('refuse encore une adresse IPv4 mal formée, sans la faire passer pour un nom', () => {
    for (const value of ['999.999.999.999', '1.2.3', '1.2.3.4.5', '192.168.1.', '300.1.1.1']) {
      const result = installerLanHostCheck(value);
      expect(result.status, `« ${value} » accepté`).not.toBe(0);
      expect(result.stdout).not.toBe('ok');
    }
  });

  it('refuse un nom d’hôte impossible plutôt que de le publier tel quel', () => {
    for (const value of ['-tempo', 'tempo lan', 'tempo_lan!', 'a'.repeat(300)]) {
      const result = installerLanHostCheck(value);
      expect(result.status, `« ${value} » accepté`).not.toBe(0);
      expect(result.stdout).not.toBe('ok');
    }
  });
});

describe('programmation des tâches pendant une installation standard', () => {
  it('appelle l’outil sur le bon état et propage un échec avant l’écran de réussite', () => {
    const dir = tempDir('tempo-install-taches-');
    try {
      const bin = path.join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(path.join(dir, 'MANIFEST.json'), '{}');
      writeFileSync(path.join(bin, 'tempo-taches.sh'), '#!/bin/bash\nprintf "%s\\n" "$@"\nexit "${JOB_RC:-0}"\n', { mode: 0o755 });
      const installer = readFileSync(path.join(PACK, 'bin', 'install-tempo.sh'), 'utf8');
      const start = installer.indexOf('TASK_NOTE=""');
      const end = installer.indexOf('if [[ "${TEMPO_QUIET:-0}"', start);
      expect(start).toBeGreaterThan(installer.indexOf('state_set status pret'));
      expect(end).toBeGreaterThan(start);
      const script = 'set -eu\ncleanup_install() { :; }\n' + installer.slice(start, end);
      const env = { TEMPO_PROFILE: 'standard', TEMPO_STATE_DIR: '/instance test', PACK_ROOT: dir, INSTALLED_TOOLS: dir };
      expect(run('bash', ['-c', script], { env }).stdout.trim().split('\n')).toEqual(['--state-dir', '/instance test', '--retablir']);
      expect(run('bash', ['-c', script], { env: { ...env, JOB_RC: '23' } }).status).toBe(23);
      expect(run('bash', ['-c', script], { env: { ...env, TEMPO_PROFILE: 'disposable-test' } }).stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
