#!/usr/bin/env bash
# Code rollback only when the verified update changed no migration inventory.
# A changed schema needs a planned complete restore; this command never undoes SQL.
set -Eeuo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HERE}/../lib/common.sh"
RELEASE_TOOL="${HERE}/tempo-release.mjs"
RECEIPT=""
while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --receipt) RECEIPT="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" && -n "$RECEIPT" ]] || die "--state-dir et --receipt requis."
state_load
state_export
[[ "$(state_get status)" == pret ]] || die "L'instance doit être prête ; une release échouée exige une restauration planifiée."
TEMPO_STATE_DIR="$(cd "$TEMPO_STATE_DIR" && pwd)"
RECEIPT="$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$RECEIPT")"
case "$RECEIPT" in "${TEMPO_STATE_DIR}/receipts/"*/receipt.json) ;; *) die "Reçu hors du répertoire privé de l'instance." ;; esac
LOCK="${TEMPO_STATE_DIR}/.release-operation.lock"
mkdir "$LOCK" 2>/dev/null || die "Une opération d'installation ou de release est déjà verrouillée."
printf '%s\n' "$$" >"$LOCK/pid"
MUTATING=0; SUCCESS=0; JOURNAL=""
finish() {
  local status=$?
  trap - EXIT
  if (( MUTATING && ! SUCCESS )); then
    compose stop proxy tempo-prod tempo-dev tempo-staging >/dev/null 2>&1 || true
    state_set status a-verifier >/dev/null 2>&1 || true
    [[ -z "$JOURNAL" ]] || node "$RELEASE_TOOL" journal "$JOURNAL" failed >/dev/null 2>&1 || true
    warn "Retour de code interrompu ; applications arrêtées. Le reçu conserve le point de retour complet."
  fi
  rm -f "$LOCK/pid"; rmdir "$LOCK" 2>/dev/null || true
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$(state_get release.sourceSha | cut -c1-12)"
WORK="${TEMPO_STATE_DIR}/receipts/rollback-${STAMP}"
mkdir "$WORK"
node "$RELEASE_TOOL" rollback-plan "$RECEIPT" "$(state_file)" "$WORK/target-release.json"
OLD_SHA="$(node "$RELEASE_TOOL" json-get "$WORK/target-release.json" sourceSha)"
OLD_IMAGE="$(node "$RELEASE_TOOL" json-get "$WORK/target-release.json" image)"
OLD_ID="$(node "$RELEASE_TOOL" json-get "$WORK/target-release.json" imageId)"
OLD_PACK="${TEMPO_STATE_DIR}/releases/${OLD_SHA}/pack"
CURRENT_PACK="${TEMPO_STATE_DIR}/releases/$(state_get release.sourceSha)/pack"
node "$RELEASE_TOOL" compatible "$OLD_PACK" "$CURRENT_PACK"
[[ "$(docker image inspect --format '{{.Id}}' "$OLD_IMAGE")" == "$OLD_ID" ]] || die "L'image précédente exacte n'est plus disponible."
[[ "$(docker image inspect --format '{{.Id}}' "$(state_get release.image)")" == "$(state_get release.imageId)" ]] || die "L'image courante a changé depuis son reçu."
"${HERE}/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"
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
node "$RELEASE_TOOL" migrations "$OLD_PACK" "$WORK/before/all.json" equal >"$WORK/schema-check.json"
BACKUP_DIR="${TEMPO_STATE_DIR}/backups/pre-rollback-${STAMP}"
"${HERE}/tempo-backup.sh" --state-dir "$TEMPO_STATE_DIR" --dest "$BACKUP_DIR"
"${HERE}/tempo-restore.sh" --state-dir "$TEMPO_STATE_DIR" --from "$BACKUP_DIR" --disposable --env all
JOURNAL="$WORK/receipt.json"
node - "$JOURNAL" "$(state_file)" "$WORK/target-release.json" "$BACKUP_DIR" "$RECEIPT" <<'NODE'
const fs = require('node:fs');
const [file, stateFile, target, backupPoint, updateReceipt] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile));
fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, kind: 'code-rollback', phase: 'prepared',
  instanceId: state.instanceId, previousRelease: state.release, nextRelease: JSON.parse(fs.readFileSync(target)),
  backupPoint, restoreVerified: true, updateReceipt, schemaChanged: false, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
NODE
MUTATING=1
state_set status mise-a-jour
compose stop proxy tempo-prod tempo-dev tempo-staging >/dev/null
capture_migrations "$WORK/quiescent"
node "$RELEASE_TOOL" migrations "$OLD_PACK" "$WORK/quiescent/all.json" equal >/dev/null
state_release_replace "$WORK/target-release.json"
state_export
state_write_compose_env
TEMPO_PACK_DIR="${OLD_PACK}/deploy/linux"
TEMPO_COMPOSE_DIR="${TEMPO_PACK_DIR}/compose"
compose up -d --no-deps tempo-prod tempo-dev tempo-staging >/dev/null
for env in prod dev staging; do
  wait_healthy "$(instance_service "$env")" 90 2
  [[ "$(docker inspect --format '{{.Image}}' "$(container_of "$(instance_service "$env")")")" == "$OLD_ID" ]] || die "Un processus sert une autre image."
done
compose up -d --no-deps proxy >/dev/null
"${TEMPO_PACK_DIR}/bin/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"
node "$RELEASE_TOOL" select "$TEMPO_STATE_DIR" "$OLD_SHA"
state_set status pret
node "$RELEASE_TOOL" journal "$JOURNAL" passed
SUCCESS=1
ok "Retour de code vérifié, aucune migration inversée. Reçu : ${JOURNAL}"
