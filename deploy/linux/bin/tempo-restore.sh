#!/usr/bin/env bash
# Restore only a complete snapshot of the same local instance. Validation uses
# owned scratch databases/volumes; a real restore assembles everything offline.
set -Eeuo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HERE}/../lib/common.sh"
source "${HERE}/../lib/backup.sh"
FROM="" TARGET_ENV=all DISPOSABLE=0 CONFIRM_INSTANCE=""
while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --from) FROM="${2:?}"; shift ;;
    --disposable) DISPOSABLE=1 ;;
    --env) TARGET_ENV="${2:?}"; shift ;;
    --confirm-instance) CONFIRM_INSTANCE="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" && "$FROM" == /* && -d "$FROM" && ! -L "$FROM" ]] || die "--state-dir et --from absolu vers un lot réel requis."
case "$TARGET_ENV" in prod|dev|staging|all) ;; *) die "--env doit valoir all, prod, dev ou staging." ;; esac
state_load
state_export
backup_manifest verify "$FROM" "$(state_file)" >/dev/null
node "${HERE}/tempo-state.mjs" validate "${FROM}/config/instance.json" >/dev/null
for suffix in "${BACKUP_VOLUMES[@]}"; do backup_manifest validate-tar "${FROM}/volumes/${suffix}.tar.gz"; done

# Never trust a tag that has since moved: all three captured image identities
# must still be available. No pull, retag or database engine downgrade here.
SAVED_APP="$(backup_manifest get "$FROM" imageIds.app)"
for component in app postgres proxy; do
  image_id="$(backup_manifest get "$FROM" "imageIds.${component}")"
  [[ "$(backup_image_id "$image_id")" == "$image_id" ]] || die "Image capturée indisponible : restaurer d’abord son archive d’image."
done
NONCE="$(openssl rand -hex 12)"
SCRATCH_DATABASES=() SCRATCH_VOLUMES=()
RECEIPT="" MUTATING=0 COMPLETE=0 AVAILABILITY=not_checked

cleanup_scratch() {
  local database volume found code=0
  for database in "${SCRATCH_DATABASES[@]}"; do
    found="$(backup_sql tempo_bootstrap postgres <<SQL
SELECT pg_catalog.pg_get_userbyid(datdba)||':'||coalesce(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname='${database}';
SQL
)" || { code=1; continue; }
    if [[ "$found" == "tempo_bootstrap:tempo-restore-${NONCE}" ]]; then
      backup_sql tempo_bootstrap postgres >/dev/null <<SQL
DROP DATABASE ${database};
SQL
      [[ $? == 0 ]] || code=1
    elif [[ -n "$found" ]]; then code=1; fi
  done
  for volume in "${SCRATCH_VOLUMES[@]}"; do
    found="$(docker volume inspect --format '{{index .Labels "com.tempo.restore-owner"}}' "$volume" 2>/dev/null)" || { code=1; continue; }
    if [[ "$found" == "$NONCE" ]]; then docker volume rm "$volume" >/dev/null || code=1; else code=1; fi
  done
  (( code == 0 )) || return 1
  SCRATCH_DATABASES=() SCRATCH_VOLUMES=()
}

write_receipt() {
  [[ -n "$RECEIPT" ]] || return 0
  node - "$RECEIPT" "$FROM" "$TEMPO_INSTANCE_ID" "$DISPOSABLE" "$TARGET_ENV" "$1" "$AVAILABILITY" "${BACKUP_RUNNING[@]}" <<'NODE'
const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');
const [file,from,instanceId,control,environment,status,availability,...previouslyRunning]=process.argv.slice(2);
const manifest=JSON.parse(fs.readFileSync(path.join(from,'manifest.json'),'utf8'));
const value={schemaVersion:1,kind:control==='1'?'restore-control':'restore',instanceId,status,availability,environment,sourceSha:manifest.instance.release.sourceSha,backupManifestSha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(from,'manifest.json'))).digest('hex'),previouslyRunning,updatedAt:new Date().toISOString()};
fs.writeFileSync(file+'.new',JSON.stringify(value,null,2)+'\n',{mode:0o600});fs.renameSync(file+'.new',file);
NODE
}
finish() {
  local code=$?
  trap - EXIT INT TERM
  if ! cleanup_scratch; then code=1; warn "Nettoyage de contrôle incomplet ; conserver le reçu et examiner les seules ressources marquées."; fi
  if (( MUTATING && ! COMPLETE )); then
    compose stop proxy tempo-prod tempo-dev tempo-staging >/dev/null 2>&1 || true
    state_set status a-verifier >/dev/null 2>&1 || true
    warn "Restauration interrompue ; services maintenus arrêtés. Le point de retour pré-restauration est conservé."
    code=1
  fi
  if (( code != 0 )); then write_receipt failed || true; fi
  backup_end || code=1
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if (( ! DISPOSABLE )); then
  [[ "$TARGET_ENV" == all ]] || die "Une restauration réelle doit remplacer le lot complet : --env all."
  if [[ -n "$CONFIRM_INSTANCE" ]]; then
    [[ "$TEMPO_PROFILE" == disposable-test && "$CONFIRM_INSTANCE" == "$TEMPO_INSTANCE_ID" && "$TEMPO_STATE_DIR" == /*_test && -f "$TEMPO_STATE_DIR/.disposable-test" && "$(cat "$TEMPO_STATE_DIR/.disposable-test")" == "$TEMPO_INSTANCE_ID" ]] || die "Confirmation automatique réservée à l’instance jetable possédée."
  else
    confirm_explicit "Restaurer toutes les bases, fichiers et secrets de cette instance" "$TEMPO_INSTANCE_ID"
  fi
  [[ "$(backup_manifest get "$FROM" instance.release.postgresImage)" == "$TEMPO_PG_IMAGE" ]] || die "Changement de moteur PostgreSQL refusé : restauration planifiée séparément requise."
  cmp -s "${FROM}/config/secrets/env.postgres" "${TEMPO_STATE_DIR}/secrets/env.postgres" || die "Secrets PostgreSQL modifiés depuis le lot : aucune rotation implicite permise."
  SAVED_SHA="$(backup_manifest get "$FROM" instance.release.sourceSha)"
  RETAINED="${TEMPO_STATE_DIR}/releases/${SAVED_SHA}/pack"
  [[ -d "$RETAINED" ]] || die "Sources de la release sauvegardée absentes du magasin local."
  [[ "$(node "${HERE}/tempo-release.mjs" get "$RETAINED" sourceSha)" == "$SAVED_SHA" ]] || die "Sources sauvegardées non vérifiées."
  for mapping in 'app image' 'postgres postgresImage' 'proxy caddyImage'; do
    read -r component field <<<"$mapping"
    saved_ref="$(backup_manifest get "$FROM" "instance.release.${field}")"
    [[ "$(backup_image_id "$saved_ref")" == "$(backup_manifest get "$FROM" "imageIds.${component}")" ]] || die "Une référence d’image capturée a changé ; restauration refusée."
  done
  backup_release_lock
  # Child operations recognize our ancestor-owned release lock; each owns its
  # own backup lock. No restore mutation occurs until both operations passed.
  PRE_BACKUP="${TEMPO_STATE_DIR}/backups/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)-${NONCE}"
  "${HERE}/tempo-backup.sh" --state-dir "$TEMPO_STATE_DIR" --dest "$PRE_BACKUP"
  "${HERE}/tempo-restore.sh" --state-dir "$TEMPO_STATE_DIR" --from "$FROM" --disposable --env all
fi
backup_begin
install -d -m 0700 "${TEMPO_STATE_DIR}/receipts"
RECEIPT="${TEMPO_STATE_DIR}/receipts/restore-${NONCE}.json"
write_receipt running
backup_assert_service postgres >/dev/null
TEMPO_IMAGE="$SAVED_APP"

if (( DISPOSABLE )); then
  for env in "${BACKUP_ENVS[@]}"; do
    [[ "$TARGET_ENV" == all || "$TARGET_ENV" == "$env" ]] || continue
    database="tempo_restore_${NONCE}_${env}_test"
    # CREATE fails rather than adopting an existing resource; only a successful
    # create and exact marker authorize the cleanup below.
    backup_sql tempo_bootstrap postgres >/dev/null <<SQL
CREATE DATABASE ${database} OWNER tempo_bootstrap ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
COMMENT ON DATABASE ${database} IS 'tempo-restore-${NONCE}';
REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
SQL
    SCRATCH_DATABASES+=("$database")
    backup_pg tempo_bootstrap "$database" pg_restore -w --no-owner --no-privileges --exit-on-error <"${FROM}/databases/${env}.dump"
    backup_fingerprint tempo_bootstrap "$database" "${BACKUP_WORK}/${env}"
    cmp -s "${FROM}/databases/${env}.fingerprints.tsv" "${BACKUP_WORK}/${env}.fingerprints.tsv" || die "Contenu restauré différent de l’instantané."
    cmp -s "${FROM}/databases/${env}.migrations.tsv" "${BACKUP_WORK}/${env}.migrations.tsv" || die "Migrations restaurées différentes de l’instantané."
  done
  for suffix in "${BACKUP_VOLUMES[@]}"; do
    volume="${TEMPO_VOLUME_PREFIX}_restore_${NONCE}_${suffix}"
    ! docker volume inspect "$volume" >/dev/null 2>&1 || die "Volume de contrôle déjà existant."
    docker volume create --label "com.tempo.restore-owner=${NONCE}" --label "com.tempo.instance=${TEMPO_INSTANCE_ID}" "$volume" >/dev/null
    SCRATCH_VOLUMES+=("$volume")
    [[ "$(docker volume inspect --format '{{index .Labels "com.tempo.restore-owner"}}' "$volume")" == "$NONCE" ]] || die "Volume de contrôle sans marqueur exact."
    backup_extract_volume "$volume" "${FROM}/volumes/${suffix}.tar.gz"
    backup_compare_volume "$volume" "${FROM}/volumes/${suffix}.tar.gz"
  done
  backup_manifest verify "$FROM" "$(state_file)" >/dev/null
  cleanup_scratch
  AVAILABILITY=not_applicable
  write_receipt passed
  COMPLETE=1
  ok "Restauration de contrôle vérifiée (${TARGET_ENV}, fichiers et CA) ; ressources jetables retirées."
  exit 0
fi

# Actual restore: validation finished, now assemble the entire snapshot while
# every writer and proxy is stopped. A failure never starts a partial instance.
for suffix in "${BACKUP_VOLUMES[@]}"; do backup_assert_volume "$suffix" >/dev/null; done
backup_pause
MUTATING=1
write_receipt running
for env in "${BACKUP_ENVS[@]}"; do
  database="$(instance_db "$env")"
  backup_sql tempo_operator "$database" >/dev/null <<'SQL'
DROP SCHEMA public CASCADE;
CREATE SCHEMA public AUTHORIZATION tempo_operator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
  backup_pg tempo_operator "$database" pg_restore -w --clean --if-exists --no-owner --no-privileges --exit-on-error <"${FROM}/databases/${env}.dump"
  backup_pg tempo_operator "$database" psql -X -w -qAt -v ON_ERROR_STOP=1 -v operator_role=tempo_operator -v "runtime_role=tempo_${env}" -f - <"${RETAINED}/deploy/linux/sql/runtime-grants.sql" >/dev/null
  backup_fingerprint tempo_operator "$database" "${BACKUP_WORK}/${env}"
  cmp -s "${FROM}/databases/${env}.fingerprints.tsv" "${BACKUP_WORK}/${env}.fingerprints.tsv" || die "Contenu restauré différent de l’instantané."
  cmp -s "${FROM}/databases/${env}.migrations.tsv" "${BACKUP_WORK}/${env}.migrations.tsv" || die "Migrations restaurées différentes de l’instantané."
done
for suffix in "${BACKUP_VOLUMES[@]}"; do
  volume="$(backup_assert_volume "$suffix")"
  backup_extract_volume "$volume" "${FROM}/volumes/${suffix}.tar.gz"
  backup_compare_volume "$volume" "${FROM}/volumes/${suffix}.tar.gz"
done
backup_manifest verify "$FROM" "$(state_file)" >/dev/null
# Replace directory contents instead of merging stale files. All targets are
# fixed children of this instance; .backup-work and the pre-backup stay intact.
for item in instance.json compose.env secrets caddy; do
  [[ ! -L "${TEMPO_STATE_DIR}/${item}" ]] || die "Destination de configuration liée : restauration refusée."
  rm -rf -- "${TEMPO_STATE_DIR:?}/${item}"
  cp -a "${FROM}/config/${item}" "${TEMPO_STATE_DIR}/${item}"
done
chmod 0700 "${TEMPO_STATE_DIR}/secrets"
chmod 0755 "${TEMPO_STATE_DIR}/caddy"
chmod 0644 "${TEMPO_STATE_DIR}/caddy/Caddyfile"
state_load
state_export
TEMPO_PACK_DIR="${RETAINED}/deploy/linux"
TEMPO_COMPOSE_DIR="${TEMPO_PACK_DIR}/compose"
node "${HERE}/tempo-release.mjs" select "$TEMPO_STATE_DIR" "$SAVED_SHA"
# Recreate all four definitions without starting them: an initially stopped
# service must also use the captured image/config on its eventual next start.
# Then start only the previously active services. PostgreSQL is not recreated.
compose up --no-start --no-deps --force-recreate tempo-prod tempo-dev tempo-staging proxy >/dev/null
if (( ${#BACKUP_RUNNING[@]} )); then
  compose start "${BACKUP_RUNNING[@]}" >/dev/null
  for service in "${BACKUP_RUNNING[@]}"; do
    if [[ "$service" == proxy ]]; then
      id="$(backup_assert_service proxy)"
      [[ "$(docker inspect --format '{{.State.Running}}' "$id")" == true ]] || die "Proxy restauré non actif."
    else wait_healthy "$service" 90 2; fi
  done
fi
BACKUP_PAUSED=0
if (( ${#BACKUP_RUNNING[@]} == 4 )); then
  "${TEMPO_PACK_DIR}/bin/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"
  state_set status pret >/dev/null
  AVAILABILITY=healthy
else
  # A restored status=pret is not evidence of availability when services were
  # deliberately stopped (including after a failed update). Keep that state
  # of execution, and require a health check after the operator's later start.
  state_set status a-verifier >/dev/null
  AVAILABILITY=preserved_stopped_services
fi
write_receipt passed
COMPLETE=1
if [[ "$AVAILABILITY" == healthy ]]; then
  ok "Données restaurées et instance saine. Point de retour : ${PRE_BACKUP}"
else
  ok "Données restaurées ; services initialement arrêtés conservés arrêtés, disponibilité à vérifier. Point de retour : ${PRE_BACKUP}"
fi
