#!/usr/bin/env bash
# Application update with a checked restoration point and an atomic release.
# Schema/infrastructure downgrades are never performed automatically.
set -Eeuo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HERE}/../lib/common.sh"
RELEASE_TOOL="${HERE}/tempo-release.mjs"
NEW_PACK=""
# --offline-dir : dossier « offline » du paquet hors ligne de la NOUVELLE version
# (extrait par « --extract-to » du fichier d'installation). L'image applicative
# vient alors de lui, déjà construite ; rien n'est téléchargé.
TEMPO_OFFLINE_DIR=""
while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --package) NEW_PACK="${2:?}"; shift ;;
    --offline-dir) TEMPO_OFFLINE_DIR="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" && -n "$NEW_PACK" ]] || die "--state-dir et --package requis."
if [[ -n "$TEMPO_OFFLINE_DIR" ]]; then
  [[ "$TEMPO_OFFLINE_DIR" == /* && -d "$TEMPO_OFFLINE_DIR" ]] \
    || die "--offline-dir doit désigner, par un chemin absolu, le dossier « offline » extrait d'un paquet hors ligne."
  TEMPO_OFFLINE_DIR="$(cd "$TEMPO_OFFLINE_DIR" && pwd -P)"
  export TEMPO_OFFLINE_DIR
  # shellcheck source=../lib/offline.sh
  source "${HERE}/../lib/offline.sh"
fi
state_load
state_export
[[ "$(state_get status)" == pret ]] || die "L'instance doit être prête avant une mise à jour."
TEMPO_STATE_DIR="$(cd "$TEMPO_STATE_DIR" && pwd)"
LOCK="${TEMPO_STATE_DIR}/.release-operation.lock"
mkdir "$LOCK" 2>/dev/null || die "Une opération d'installation ou de release est déjà verrouillée."
printf '%s\n' "$$" >"$LOCK/pid"
release_update_lock() {
  [[ "$(cat "$LOCK/pid" 2>/dev/null || true)" == "$$" ]] || return 0
  rm -f "$LOCK/pid"
  rmdir "$LOCK"
}
JOURNAL=""; MUTATING=0; SUCCESS=0
finish() {
  local status=$?
  trap - EXIT
  if (( MUTATING && ! SUCCESS )); then
    compose stop proxy tempo-prod tempo-dev tempo-staging >/dev/null 2>&1 || true
    state_set status a-verifier >/dev/null 2>&1 || true
    [[ -z "$JOURNAL" ]] || node "$RELEASE_TOOL" journal "$JOURNAL" failed >/dev/null 2>&1 || true
    warn "Mise à jour interrompue ; applications arrêtées. Consultez le reçu et restaurez le point de retour avant reprise."
  fi
  release_update_lock || true
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
CURRENT_SHA="$(state_get release.sourceSha)"
OLD_PACK="$(node "$RELEASE_TOOL" retain "${TEMPO_PACK_DIR}/../.." "$TEMPO_STATE_DIR")"
[[ "$(node "$RELEASE_TOOL" get "$OLD_PACK" sourceSha)" == "$CURRENT_SHA" ]] || die "Exécutez la mise à jour depuis le pack actuellement installé."
NEW_PACK="$(node "$RELEASE_TOOL" retain "$NEW_PACK" "$TEMPO_STATE_DIR")"
NEW_SHA="$(node "$RELEASE_TOOL" get "$NEW_PACK" sourceSha)"
[[ "$NEW_SHA" != "$CURRENT_SHA" ]] || die "Ce commit est déjà installé."
node "$RELEASE_TOOL" compatible "$OLD_PACK" "$NEW_PACK"
PREVIOUS_IMAGE="$(state_get release.image)"
PREVIOUS_ID="$(state_get release.imageId)"
[[ "$(docker image inspect --format '{{.Id}}' "$PREVIOUS_IMAGE")" == "$PREVIOUS_ID" ]] || die "L'image courante ne correspond plus à son empreinte enregistrée."
"${HERE}/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)-${NEW_SHA:0:12}"
WORK="${TEMPO_STATE_DIR}/receipts/update-${STAMP}"
mkdir "$WORK"
JOURNAL="$WORK/receipt.json"
node "$RELEASE_TOOL" json-extract "$(state_file)" release "$WORK/previous-release.json"
capture_migrations() {
  local directory="$1" env
  mkdir -p "$directory"
  for env in prod dev staging; do
    compose exec -T postgres psql -X -w -qAt -v ON_ERROR_STOP=1 -U tempo_operator -d "$(instance_db "$env")" \
      -c 'SELECT COALESCE(json_agg(json_build_object('\''name'\'',migration_name,'\''checksum'\'',checksum,'\''finished'\'',finished_at IS NOT NULL,'\''rolledBack'\'',rolled_back_at IS NOT NULL)), '\''[]'\''::json) FROM public."_prisma_migrations";' >"${directory}/${env}.json"
  done
  node - "$directory" <<'NODE'
const fs = require('node:fs'), path = require('node:path');
const dir = process.argv[2], result = {};
for (const env of ['prod', 'dev', 'staging']) result[env] = JSON.parse(fs.readFileSync(path.join(dir, env + '.json'), 'utf8'));
fs.writeFileSync(path.join(dir, 'all.json'), JSON.stringify(result), { mode: 0o600 });
NODE
}
capture_migrations "$WORK/before"
node "$RELEASE_TOOL" migrations "$OLD_PACK" "$WORK/before/all.json" equal >"$WORK/previous-schema.json"
node "$RELEASE_TOOL" migrations "$NEW_PACK" "$WORK/before/all.json" update >"$WORK/migration-plan.json"

BACKUP_DIR="${TEMPO_STATE_DIR}/backups/pre-update-${STAMP}"
"${HERE}/tempo-backup.sh" --state-dir "$TEMPO_STATE_DIR" --dest "$BACKUP_DIR"
"${HERE}/tempo-restore.sh" --state-dir "$TEMPO_STATE_DIR" --from "$BACKUP_DIR" --disposable --env all
NEW_IMAGE="tempo:$(state_get instanceId)-${NEW_SHA:0:12}"
NEW_NODE_IMAGE="$(node "$RELEASE_TOOL" get "$NEW_PACK" images.node)"
case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "Architecture non prise en charge." ;; esac
if [[ -n "$TEMPO_OFFLINE_DIR" ]]; then
  # Hors ligne : l'image a été construite à la fabrication du paquet, depuis ce
  # même commit. Elle est contrôlée contre l'inventaire avant d'être adoptée.
  offline_verify_bundle "$(node "$RELEASE_TOOL" get "$NEW_PACK" version)" "$NEW_SHA" "$ARCH"
  OFFLINE_APP_REF="$(offline_load_image app)"
  [[ "$OFFLINE_APP_REF" == "tempo-bundle/app:${NEW_SHA:0:12}" ]] \
    || die "Paquet hors ligne : l'image applicative n'est pas celle du commit ${NEW_SHA:0:12}."
  docker tag "$OFFLINE_APP_REF" "$NEW_IMAGE"
else
docker build --platform "linux/$ARCH" --build-arg "NODE_BASE=$NEW_NODE_IMAGE" --tag "$NEW_IMAGE" \
  --file "${NEW_PACK}/deploy/linux/Dockerfile" "$NEW_PACK"
fi
NEW_ID="$(docker image inspect --format '{{.Id}}' "$NEW_IMAGE")"
[[ "$NEW_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || die "Empreinte de la nouvelle image absente."
node - "$WORK" "$(state_file)" "$NEW_PACK/MANIFEST.json" "$NEW_IMAGE" "$NEW_ID" "$BACKUP_DIR" <<'NODE'
const fs = require('node:fs'), path = require('node:path');
const [work, stateFile, manifestFile, image, imageId, backupPoint] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile)), manifest = JSON.parse(fs.readFileSync(manifestFile));
const migration = JSON.parse(fs.readFileSync(path.join(work, 'migration-plan.json')));
const nextRelease = { version: manifest.version, sourceSha: manifest.sourceSha, image, imageId,
  postgresImage: manifest.images.postgres, caddyImage: manifest.images.caddy,
  updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') };
fs.writeFileSync(path.join(work, 'next-release.json'), JSON.stringify(nextRelease), { mode: 0o600 });
fs.writeFileSync(path.join(work, 'receipt.json'), JSON.stringify({ schemaVersion: 1, kind: 'update', phase: 'prepared',
  instanceId: state.instanceId, previousRelease: state.release, nextRelease, backupPoint,
  restoreVerified: true, schemaChanged: migration.schemaChanged, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
NODE
MUTATING=1
state_set status mise-a-jour
compose stop proxy tempo-prod tempo-dev tempo-staging >/dev/null
node "$RELEASE_TOOL" journal "$JOURNAL" migrating
# Recheck after writers stopped: a concurrent migration cannot slip through the backup window.
capture_migrations "$WORK/quiescent"
node "$RELEASE_TOOL" migrations "$OLD_PACK" "$WORK/quiescent/all.json" equal >/dev/null
operator_password="$(secret_value "${TEMPO_STATE_DIR}/secrets/env.secrets" OPERATOR_PASSWORD)"
for env in prod dev staging; do
  (
    export TEMPO_IMAGE="$NEW_IMAGE"
    export DATABASE_URL="postgresql://tempo_operator:${operator_password}@$(instance_db_host):5432/$(instance_db "$env")?schema=public"
    compose run --rm --no-deps -e DATABASE_URL --entrypoint sh "$(instance_service "$env")" -c 'pnpm exec prisma migrate deploy' >/dev/null
  )
  compose exec -T postgres psql -X -w -qAt -v ON_ERROR_STOP=1 -U tempo_operator -d "$(instance_db "$env")" \
    -v operator_role=tempo_operator -v runtime_role="tempo_${env}" -f - <"${NEW_PACK}/deploy/linux/sql/runtime-grants.sql"
done
unset operator_password
capture_migrations "$WORK/after"
node "$RELEASE_TOOL" migrations "$NEW_PACK" "$WORK/after/all.json" equal >"$WORK/applied-schema.json"
node "$RELEASE_TOOL" journal "$JOURNAL" switching
state_release_replace "$WORK/next-release.json"
state_export
state_write_compose_env
TEMPO_PACK_DIR="${NEW_PACK}/deploy/linux"
TEMPO_COMPOSE_DIR="${TEMPO_PACK_DIR}/compose"
compose up -d --no-deps tempo-prod tempo-dev tempo-staging >/dev/null
for env in prod dev staging; do
  wait_healthy "$(instance_service "$env")" 90 2
  [[ "$(docker inspect --format '{{.Image}}' "$(container_of "$(instance_service "$env")")")" == "$NEW_ID" ]] || die "Un processus sert une autre image."
done
compose up -d --no-deps proxy >/dev/null
# Fichier du proxy, certificat et page d'aide repris du NOUVEAU pack, par ses
# propres outils (les fonctions chargées ici sont celles de l'ancien). L'outil
# sait qu'il est appelé depuis cette opération, qui tient le verrou.
if [[ -f "${TEMPO_PACK_DIR}/bin/tempo-adresses.sh" ]]; then
  bash "${TEMPO_PACK_DIR}/bin/tempo-adresses.sh" --state-dir "$TEMPO_STATE_DIR" --appliquer --dans-operation
fi
"${TEMPO_PACK_DIR}/bin/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"
node "$RELEASE_TOOL" select "$TEMPO_STATE_DIR" "$NEW_SHA"
state_set status pret
node "$RELEASE_TOOL" journal "$JOURNAL" passed
SUCCESS=1
# Le service de suivi des adresses repart sur les outils du pack sélectionné.
if [[ -f "${TEMPO_PACK_DIR}/bin/tempo-adresses.sh" ]]; then
  bash "${TEMPO_PACK_DIR}/bin/tempo-adresses.sh" --state-dir "$TEMPO_STATE_DIR" --suivi auto || true
fi
if [[ "$TEMPO_PROFILE" == standard && -f "${TEMPO_PACK_DIR}/bin/tempo-taches.sh" ]]; then
  release_update_lock
  bash "${TEMPO_PACK_DIR}/bin/tempo-taches.sh" --state-dir "$TEMPO_STATE_DIR" --retablir
fi
ok "Mise à jour vérifiée. Reçu : ${JOURNAL}"
if [[ "$(node "$RELEASE_TOOL" json-get "$JOURNAL" schemaChanged)" == false ]]; then
  info "Retour de code disponible : tempo-rollback.sh --state-dir <instance> --receipt ${JOURNAL}"
else
  info "Schéma modifié : retour uniquement par restauration complète planifiée de ${BACKUP_DIR}."
fi
