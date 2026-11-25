#!/usr/bin/env bash
# Private backup/restore helpers. Source common.sh first. No secret is an argv.
set -Eeuo pipefail
umask 077
BACKUP_ENVS=(prod dev staging)
BACKUP_VOLUMES=(uploads_prod uploads_dev uploads_staging caddy_data caddy_config)
BACKUP_RUNNING=()
BACKUP_PAUSED=0
BACKUP_WORK=""
BACKUP_LOCK=""
BACKUP_RELEASE_OWNED=0

backup_release_lock() {
  local lock="${TEMPO_STATE_DIR}/.release-operation.lock" owner ancestor
  if mkdir -m 0700 "$lock" 2>/dev/null; then
    printf '%s\n' "$$" >"$lock/pid"
    BACKUP_RELEASE_OWNED=1
    return
  fi
  owner="$(cat "$lock/pid" 2>/dev/null || true)"
  [[ "$owner" =~ ^[1-9][0-9]*$ ]] || die "Verrou de release sans propriétaire vérifiable."
  ancestor=$$
  while [[ "$ancestor" =~ ^[1-9][0-9]*$ ]] && (( ancestor > 1 )); do
    [[ "$ancestor" != "$owner" ]] || return 0
    ancestor="$(ps -o ppid= -p "$ancestor" | tr -d '[:space:]')"
  done
  die "Une autre installation ou opération de release est active."
}

backup_manifest() { node "${TEMPO_PACK_DIR}/lib/backup-manifest.mjs" "$@"; }

backup_begin() {
  require_cmd docker node openssl sha256sum tar cmp ps
  state_load
  state_export
  [[ "$TEMPO_STATE_DIR" == /* && -d "$TEMPO_STATE_DIR" && ! -L "$TEMPO_STATE_DIR" ]] || die "Répertoire d’instance absolu et réel requis."
  backup_release_lock
  BACKUP_LOCK="${TEMPO_STATE_DIR}/.backup-restore.lock"
  if ! mkdir -m 0700 "$BACKUP_LOCK" 2>/dev/null; then backup_end; die "Sauvegarde/restauration déjà verrouillée ; vérifier l’opération avant toute reprise."; fi
  printf '%s\n' "$$" >"${BACKUP_LOCK}/pid"
  BACKUP_WORK="$(mktemp -d "${TEMPO_STATE_DIR}/.backup-work.XXXXXXXX")" || { backup_end; return 1; }
}

backup_end() {
  [[ -z "$BACKUP_WORK" ]] || rm -rf -- "$BACKUP_WORK"
  if [[ -n "$BACKUP_LOCK" && -f "${BACKUP_LOCK}/pid" && "$(cat "${BACKUP_LOCK}/pid")" == "$$" ]]; then
    rm -f -- "${BACKUP_LOCK}/pid"
    rmdir -- "$BACKUP_LOCK"
  fi
  if (( BACKUP_RELEASE_OWNED )); then
    local release_lock="${TEMPO_STATE_DIR}/.release-operation.lock"
    if [[ -f "$release_lock/pid" && "$(cat "$release_lock/pid")" == "$$" ]]; then rm -f -- "$release_lock/pid"; rmdir -- "$release_lock"; fi
    BACKUP_RELEASE_OWNED=0
  fi
}

backup_assert_service() {
  local id
  id="$(compose ps -aq "$1")"
  [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || die "Service d’instance absent ou ambigu : $1."
  [[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$id")" == "$TEMPO_PROJECT_NAME" ]] || die "Service d’une autre instance."
  printf '%s' "$id"
}

backup_assert_volume() {
  local name
  name="$(instance_volume "$1")"
  [[ "$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$name")" == "$TEMPO_PROJECT_NAME" ]] || die "Volume absent ou d’une autre instance."
  [[ "$(docker volume inspect --format '{{index .Labels "com.docker.compose.volume"}}' "$name")" == "tempo_$1" ]] || die "Identité logique du volume incorrecte."
  printf '%s' "$name"
}

backup_pause() {
  local service id
  BACKUP_RUNNING=()
  for service in tempo-prod tempo-dev tempo-staging proxy; do
    id="$(backup_assert_service "$service")"
    if [[ "$(docker inspect --format '{{.State.Running}}' "$id")" == true ]]; then BACKUP_RUNNING+=("$service"); fi
  done
  # Set this before stop: a partial failure must resume only previously active services.
  BACKUP_PAUSED=1
  if (( ${#BACKUP_RUNNING[@]} )); then compose stop "${BACKUP_RUNNING[@]}" >/dev/null; fi
}

backup_resume() {
  if (( BACKUP_PAUSED )); then
    if (( ${#BACKUP_RUNNING[@]} )); then compose start "${BACKUP_RUNNING[@]}" >/dev/null || return 1; fi
    BACKUP_PAUSED=0
  fi
}

backup_pg() { # ROLE DATABASE CLIENT [ARGS...] ; password only in inherited env
  local role="$1" database="$2" key
  shift 2
  case "$role" in tempo_operator) key=OPERATOR_PASSWORD ;; tempo_bootstrap) key=BOOTSTRAP_PASSWORD ;; *) die "Rôle de sauvegarde refusé." ;; esac
  [[ "$database" =~ ^[a-z][a-z0-9_]*$ ]] || die "Base de sauvegarde refusée."
  (
    PGPASSWORD="$(secret_value "${TEMPO_STATE_DIR}/secrets/env.secrets" "$key")"
    export PGPASSWORD
    if ! compose exec -T -e PGPASSWORD -e PGHOST=127.0.0.1 -e PGPORT=5432 \
      -e PGOPTIONS='-c timezone=UTC -c datestyle=ISO,YMD -c extra_float_digits=3' \
      postgres "$@" -U "$role" -d "$database" 2>"${BACKUP_WORK}/postgres-error.log"; then
      warn "Commande PostgreSQL refusée ; diagnostic privé conservé jusqu’à la fin de l’opération."
      return 1
    fi
  )
}

backup_sql() { backup_pg "$1" "$2" psql -X -w -qAt -v ON_ERROR_STOP=1 -f -; }

backup_fingerprint() { # ROLE DATABASE PREFIX; one consistent, read-only snapshot
  local role="$1" database="$2" prefix="$3"
  # psql -qAt emits only rows/COPY bytes. The framing starts with '@', whereas
  # every row_to_json COPY row starts with '{', even when user strings contain
  # marker text. The consumer hashes those exact bytes and counts COPY lines.
  backup_sql "$role" "$database" <<'SQL' | node "${TEMPO_PACK_DIR}/lib/backup-fingerprint.mjs" "$prefix"
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format(
  'SELECT %L; COPY (SELECT row_to_json(t)::text FROM public.%I t ORDER BY row_to_json(t)::text COLLATE "C") TO STDOUT; SELECT %L;',
  '@tempo-backup-v1:table:' || tablename, tablename, '@tempo-backup-v1:end:' || tablename
) FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE "C"
\gexec
SELECT '@tempo-backup-v1:migrations';
SELECT migration_name, checksum, finished_at IS NOT NULL, rolled_back_at IS NOT NULL, applied_steps_count FROM public."_prisma_migrations" ORDER BY migration_name COLLATE "C",id;
COMMIT;
\echo @tempo-backup-v1:complete
SQL
}

backup_archive_volume() {
  docker run --rm --network none --read-only --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE \
    --security-opt no-new-privileges:true --mount "type=volume,src=$1,dst=/data,readonly" \
    --entrypoint tar "$TEMPO_IMAGE" --format=posix --numeric-owner -C /data -czf - . >"$2"
  backup_manifest validate-tar "$2"
}

backup_extract_volume() { # Caller verifies exact volume ownership first.
  backup_manifest validate-tar "$2"
  docker run --rm -i --network none --read-only --user 0:0 --cap-drop ALL \
    --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER --security-opt no-new-privileges:true \
    --mount "type=volume,src=$1,dst=/data" --entrypoint sh "$TEMPO_IMAGE" -eu -c \
    'find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar --numeric-owner --same-owner -C /data -xzf -' <"$2"
}

backup_compare_volume() {
  docker run --rm -i --network none --read-only --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE \
    --security-opt no-new-privileges:true --mount "type=volume,src=$1,dst=/data,readonly" \
    --entrypoint tar "$TEMPO_IMAGE" --numeric-owner -C /data --compare -zf - <"$2" >/dev/null
}

backup_image_id() {
  local id
  id="$(docker image inspect --format '{{.Id}}' "$(runtime_image_ref "$1")")"
  [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]] || die "Image locale absente ou non identifiée."
  printf '%s' "$id"
}

backup_write_metadata() {
  node - "$1" "$(backup_image_id "$TEMPO_IMAGE")" "$(backup_image_id "$TEMPO_PG_IMAGE")" "$(backup_image_id "$TEMPO_CADDY_IMAGE")" "${BACKUP_RUNNING[@]}" <<'NODE'
const fs=require('node:fs');
const [file,app,postgres,proxy,...runningServices]=process.argv.slice(2);
fs.writeFileSync(file,JSON.stringify({imageIds:{app,postgres,proxy},runningServices})+'\n',{mode:0o600,flag:'wx'});
NODE
}
