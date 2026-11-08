import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('trois bases servies par trois processus isolés', () => {
  it('épingle chaque service sur son env, son port et son cookie de session', () => {
    const prodService = read('deploy/vps/tempo.service');
    const devService = read('deploy/vps/tempo-dev.service');
    const stagingService = read('deploy/vps/tempo-staging.service');
    const install = read('deploy/vps/install.sh');

    expect(existsSync(resolve(root, 'deploy/vps/tempo-dev.service'))).toBe(true);
    expect(prodService).toContain('EnvironmentFile=/home/ddd/apps/tempo/shared/env.prod');
    expect(prodService).toContain('Environment=TEMPO_ENV=prod');
    expect(prodService).toContain('Environment=PORT=3400');
    expect(devService).toContain('EnvironmentFile=/home/ddd/apps/tempo/shared/env.dev');
    expect(devService).toContain('Environment=TEMPO_ENV=dev');
    expect(devService).toContain('Environment=PORT=3401');
    expect(stagingService).toContain('EnvironmentFile=/home/ddd/apps/tempo/shared/env.staging');
    expect(stagingService).toContain('Environment=TEMPO_ENV=staging');
    expect(stagingService).toContain('Environment=PORT=3402');
    expect(install).toContain('SESSION_COOKIE_NAME=tempo_session');
    expect(install).toContain('SESSION_COOKIE_NAME=tempo_dev_session');
    expect(install).toContain('SESSION_COOKIE_NAME=tempo_staging_session');
    expect(install).toContain('APP_BASE_URL=https://tempo.estrasse.fr');
    expect(install).not.toContain('APP_BASE_URL=https://staging.estrasse.fr');
  });

  it('bascule les trois environnements côté Caddy par POST same-origin et cookie HttpOnly borné', () => {
    const caddy = read('deploy/vps/tempo.estrasse.fr.Caddyfile');

    expect(caddy).toContain('path /__tempo/environment/dev');
    expect(caddy).toContain('path /__tempo/environment/staging');
    expect(caddy).toContain('path /__tempo/environment/prod');
    expect(caddy.match(/method POST/g)).toHaveLength(3);
    expect(caddy.match(/header Origin https:\/\/tempo\.estrasse\.fr/g)).toHaveLength(3);
    expect(caddy.match(/redir \* \/login 303/g)).toHaveLength(3);
    expect(caddy).toContain(
      'tempo_runtime=dev; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict',
    );
    expect(caddy).toContain(
      'tempo_runtime=staging; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict',
    );
    expect(caddy).toContain(
      'tempo_runtime=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict',
    );
    expect(caddy).toContain(
      '@tempoDev header_regexp tempoRuntime Cookie "(^|;[ ]*)tempo_runtime=dev(;|$)"',
    );
    expect(caddy).toContain('reverse_proxy 127.0.0.1:3401');
    expect(caddy).toContain(
      '@tempoStaging header_regexp tempoRuntime Cookie "(^|;[ ]*)tempo_runtime=staging(;|$)"',
    );
    expect(caddy).toContain('reverse_proxy 127.0.0.1:3402');
    expect(caddy.trimEnd()).toMatch(
      /handle \{\s+(#[^\n]*\s+)*reverse_proxy 127\.0\.0\.1:3400 \{\s+lb_try_duration 15s\s+lb_try_interval 250ms\s+\}\s+\}\s+\}$/,
    );
  });

  // Décision D2 / constat X7 : STAGING reste fermé au public, PROD inchangé.
  // Identité commune vérifiée : DEV se connecte avec les identifiants de
  // l'environnement principal, sans Basic Auth Caddy. Le retrait reste subordonné
  // à la garde d'installation vérifiée (test dédié ci-dessous), jamais automatique.
  // Le bloc DEV ne doit jamais écrire le mot-clé de la directive d'authentification,
  // même en commentaire : la garde d'installation le cherche par grep dans le bloc.
  it('ferme staging par une authentification Caddy fermée par défaut, et ouvre DEV à la connexion partagée', () => {
    const caddy = read('deploy/vps/tempo.estrasse.fr.Caddyfile');
    const block = (name: string) => new RegExp(`handle @${name} \\{([\\s\\S]*?)\\n\\t\\}`).exec(caddy)?.[1] ?? '';
    const staging = block('tempoStaging');
    expect(staging).toMatch(/basic_auth \{\s+\{\$TEMPO_NONPROD_USER:ferme\} \{\$TEMPO_NONPROD_HASH:\$2a\$14\$[./A-Za-z0-9]{53}\}\s+\}/);
    expect(staging.indexOf('basic_auth')).toBeLessThan(staging.indexOf('reverse_proxy'));
    // DEV : plus aucune authentification Caddy, mais le routage et l'en-tête de
    // non-indexation sont conservés. Le refus porte aussi sur les commentaires,
    // que le grep de la garde d'installation lit comme le reste du bloc.
    const dev = block('tempoDev');
    expect(dev).not.toMatch(/basic_auth|TEMPO_NONPROD_USER|TEMPO_NONPROD_HASH/);
    expect(dev).toContain('header X-Robots-Tag "noindex, nofollow, noarchive"');
    expect(dev).toContain('reverse_proxy 127.0.0.1:3401');
    // Une seule authentification Caddy dans tout le vhost : celle de STAGING.
    expect(caddy.match(/basic_auth/g)).toHaveLength(1);
    expect(caddy.trimEnd()).toMatch(/handle \{\s+(#[^\n]*\s+)*reverse_proxy 127\.0\.0\.1:3400 \{\s+lb_try_duration 15s\s+lb_try_interval 250ms\s+\}\s+\}\s+\}$/);
    expect(read('deploy/vps/caddy-shared-apply.service')).toContain('EnvironmentFile=-%h/.config/tempo/nonprod-auth.env');
    const install = read('deploy/vps/install.sh');
    const validation = install.indexOf('bash deploy/vps/validate-vhost.sh deploy/vps/tempo.estrasse.fr.Caddyfile');
    expect(validation).toBeGreaterThan(0);
    expect(validation).toBeLessThan(install.indexOf('ln -sfn "$RELEASE" "$APP_ROOT/current"'));
    expect(install).toContain('| /usr/bin/caddy hash-password)');
    expect(install).not.toMatch(/hash-password --plaintext/);
  });

  it('déploie DEV avant PROD et vérifie la base réellement jointe', () => {
    const install = read('deploy/vps/install.sh');
    const devRestart = install.indexOf('restart_unit tempo-dev.service');
    const prodRestart = install.indexOf('restart_unit tempo.service');

    expect(devRestart).toBeGreaterThan(-1);
    expect(prodRestart).toBeGreaterThan(devRestart);
    expect(install).toContain('wait_for_health tempo-dev.service 3401 dev');
    expect(install).toContain('wait_for_health tempo.service 3400 prod');
    expect(install).toContain('>"$RELEASE/source-commit"');
    expect(install).toContain('git status --porcelain=v1');
    expect(install).toContain(
      'REVOKE CONNECT, TEMPORARY ON DATABASE tempo_prod FROM PUBLIC',
    );
    expect(install).toContain(
      'REVOKE CONNECT, TEMPORARY ON DATABASE tempo_dev FROM PUBLIC',
    );
  });

  it('rafraîchit DEV depuis un staging assaini et ne redémarre jamais PROD', () => {
    const refresh = read('deploy/vps/refresh-dev-from-prod.sh');

    expect(refresh).toContain('bash "$SOURCE_DIR/deploy/vps/backup.sh"');
    expect(refresh).toContain('--no-owner --no-privileges --exit-on-error');
    expect(refresh).toContain('DELETE FROM "Session"');
    expect(refresh).toContain('DELETE FROM "CalendarSubscription"');
    expect(refresh).toContain('rsync -a --delete -- "$UPLOADS_PROD/" "$UPLOADS_STAGE/"');
    expect(refresh).toContain('systemctl --user stop tempo-dev.service');
    expect(refresh).toContain('systemctl --user start tempo-dev.service');
    expect(refresh).toContain('ALTER DATABASE tempo_dev RENAME TO \\"$PREVIOUS_DB\\"');
    expect(refresh).toContain('ALTER DATABASE \\"$STAGING_DB\\" RENAME TO tempo_dev');
    expect(refresh).toContain("WHERE datname = :'target_db';");
    expect(refresh).not.toMatch(/-c .*WHERE datname = :'target_db'/);
    expect(refresh).toContain('"$APP_ROOT/current/source-commit"');
    expect(refresh).toContain('[ "$source_commit" = "$release_commit" ]');
    expect(refresh).not.toMatch(/(?:stop|start|restart) tempo\.service/);
    expect(refresh).not.toMatch(/(?:DROP|ALTER) DATABASE tempo_prod/);
    // Constat X7 : anonymisation avant la bascule, sans photo de profil.
    expect(refresh.indexOf('pnpm exec tsx scripts/anonymize-dev-copy.ts')).toBeGreaterThan(refresh.indexOf('scripts/migrate-acl.ts'));
    expect(refresh.indexOf('pnpm exec tsx scripts/anonymize-dev-copy.ts')).toBeLessThan(refresh.indexOf('log "Bascule atomique de DEV"'));
    expect(refresh).toContain('rm -rf -- "$UPLOADS_STAGE/avatars"');
  });

  it('sauvegarde et restaure séparément les uploads PROD et DEV', () => {
    const backup = read('deploy/vps/backup.sh');
    const restore = read('deploy/vps/restore-uploads.sh');
    const install = read('deploy/vps/install.sh');

    expect(backup).toContain('archive_uploads prod');
    expect(backup).toContain('archive_uploads dev');
    expect(backup).toContain('tar -tzf "$partial"');
    expect(backup).toContain('sha256sum -c "$output.sha256"');
    expect(backup).toContain('--restore-uploads');
    expect(restore).toContain('TEMPO_CONFIRM_UPLOAD_RESTORE');
    expect(restore).toContain('sha256sum -c "$ARCHIVE.sha256"');
    expect(restore).toContain('[ "$expected_file" = "$ARCHIVE" ]');
    expect(restore).toContain('tar -tzf "$ARCHIVE"');
    expect(restore).toContain('maintenance.lock');
    expect(restore).toContain('$SOURCE_NAME-before-restore');
    expect(restore).toContain('trap rollback_restore EXIT');
    expect(restore).toContain('contrôle de santé en échec');
    expect(install).toContain('chmod 700 "$SHARED/uploads-prod" "$SHARED/uploads-dev"');
    expect(install).toContain('umask 077');
  });

  // Lot identité commune : les routes internes ne doivent jamais être publiées,
  // et le Basic Auth de DEV ne peut être retiré qu'une fois la transition vérifiée.
  it('bloque /api/internal/* avant la distribution par environnement', () => {
    const caddy = read('deploy/vps/tempo.estrasse.fr.Caddyfile');
    const internal = caddy.indexOf('path /api/internal /api/internal/*');
    const internalBlock = caddy.indexOf('handle @internal');
    const devDispatch = caddy.indexOf('@tempoDev header_regexp');
    const stagingDispatch = caddy.indexOf('@tempoStaging header_regexp');

    expect(internal).toBeGreaterThan(-1);
    expect(internalBlock).toBeGreaterThan(internal);
    // Le bloc doit précéder TOUTE distribution : sinon poser le cookie de routage
    // suffirait à atteindre l'autorité d'identité du processus visé.
    expect(internalBlock).toBeLessThan(devDispatch);
    expect(internalBlock).toBeLessThan(stagingDispatch);
    expect(caddy.slice(internalBlock, caddy.indexOf('}', internalBlock))).toContain('respond 404');
    // Aucun reverse_proxy dans ce bloc : la route interne n'est jamais proxifiée.
    expect(caddy.slice(internalBlock, caddy.indexOf('}', internalBlock))).not.toContain('reverse_proxy');
    // L'autorité est jointe en boucle locale par le processus DEV, jamais par ce vhost.
    expect(caddy).not.toMatch(/reverse_proxy[^\n]*\/api\/internal/);
  });

  it('refuse de publier un vhost DEV sans Basic Auth tant que la transition partagée n’est pas vérifiée', () => {
    const install = read('deploy/vps/install.sh');
    const devBlock = install.indexOf('dev_vhost_block=$(awk');
    const guard = install.indexOf("printf '%s\\n' \"$dev_vhost_block\" | grep -q 'basic_auth'");
    const refusal = install.indexOf('Rétablissez basic_auth ou terminez la configuration');
    expect(devBlock).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(devBlock);
    expect(refusal).toBeGreaterThan(guard);
    // La garde est un échec bloquant, pas un avertissement.
    expect(install.slice(guard, guard + 600)).toContain('exit 1');
    // La vérification est déportée dans un script distinct, exécuté ici.
    expect(install.slice(guard, refusal)).toContain('deploy/vps/check-identity-transition.sh');
    // STAGING conserve sa protection : le bloc examiné est bien celui de DEV.
    expect(install.slice(devBlock, devBlock + 120)).toContain('handle @tempoDev');
    // Le vhost livré est bien le cas « authentification retirée » : c'est donc la
    // garde d'installation qui décide à chaque déploiement, et non une absence
    // laissée par inadvertance dans le dépôt. STAGING garde la sienne : un bloc.
    expect(read('deploy/vps/tempo.estrasse.fr.Caddyfile').match(/basic_auth/g)).toHaveLength(1);
    // STAGING : le vhost est contrôlé séparément et son basic_auth est exigé.
    expect(install).toContain('handle @tempoStaging');
    expect(install.indexOf('handle @tempoStaging')).toBeGreaterThan(guard);
    // Un vhost qui ne bloque pas les routes internes fait échouer le déploiement.
    expect(install).toContain('Le vhost ne bloque pas /api/internal/*');
    // Valeurs non secrètes posées d’office ; les secrets restent hors dépôt.
    expect(install).toContain('ensure_env_key "$SHARED/env.prod" TEMPO_IDENTITY_AUTHORITY local');
    expect(install).toContain('ensure_env_key "$SHARED/env.dev" TEMPO_DEV_ADMIN_LOGIN admin');
    // Aucune affectation littérale de secret dans le script (les seules occurrences
    // autorisées sont des lectures de fichiers d'environnement).
    expect(install).not.toMatch(/^\s*(?:export\s+)?TEMPO_IDENTITY_HOST_TOKEN=[A-Za-z0-9]/m);
    expect(install).not.toMatch(/^\s*(?:export\s+)?TEMPO_IDENTITY_AUTHORITY_TOKEN=[A-Za-z0-9]/m);
    expect(install).not.toMatch(/^\s*(?:export\s+)?TEMPO_DEV_ADMIN_PASSWORD=[A-Za-z0-9]/m);
    expect(install).toContain('dev-anonymized.stamp');
    expect(read('deploy/vps/refresh-dev-from-prod.sh')).toContain('dev-anonymized.stamp');
  });
});
