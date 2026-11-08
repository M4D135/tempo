#!/usr/bin/env bash
# A private, quiesced snapshot: DB3, uploads3, proxy CA/config and instance secrets.
set -Eeuo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HERE}/../lib/common.sh"
source "${HERE}/../lib/backup.sh"
DEST=""
while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --dest) DEST="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" ]] || die "--state-dir requis."
backup_begin
finish() {
  local code=$?
  trap - EXIT INT TERM
  if ! backup_resume; then warn "Reprise des services incomplète : intervention requise sur cette instance."; code=1; fi
  backup_end || code=1
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
DEST="${DEST:-${TEMPO_STATE_DIR}/backups/$(date -u +%Y%m%dT%H%M%SZ)-$(openssl rand -hex 4)}"
node - "$TEMPO_STATE_DIR" "$DEST" <<'NODE'
const fs=require('node:fs'),p=require('node:path');
const [root,dest]=process.argv.slice(2), base=p.join(root,'backups');
try {
  if(!fs.existsSync(base))fs.mkdirSync(base,{mode:0o700});
  if(fs.realpathSync(base)!==base || p.dirname(dest)!==base || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p.basename(dest)) || fs.existsSync(dest))throw Error();
} catch {console.error('Destination de sauvegarde existante ou hors instance.');process.exit(1);}
NODE
PARTIAL="${DEST}.partial"
[[ ! -e "$PARTIAL" ]] || die "Lot partiel déjà présent : préserver et examiner."
mkdir -m 0700 "$PARTIAL" "$PARTIAL/databases" "$PARTIAL/volumes" "$PARTIAL/config"
backup_assert_service postgres >/dev/null
for suffix in "${BACKUP_VOLUMES[@]}"; do backup_assert_volume "$suffix" >/dev/null; done
info "Mise en pause des seuls services actuellement actifs"
backup_pause
backup_write_metadata "${BACKUP_WORK}/metadata.json"
for env in "${BACKUP_ENVS[@]}"; do
  database="$(instance_db "$env")"
  backup_pg tempo_operator "$database" pg_dump -w --format=custom --no-owner --no-privileges >"${PARTIAL}/databases/${env}.dump"
  [[ -s "${PARTIAL}/databases/${env}.dump" ]] || die "Sauvegarde de base vide."
  backup_fingerprint tempo_operator "$database" "${PARTIAL}/databases/${env}"
done
for suffix in "${BACKUP_VOLUMES[@]}"; do
  backup_archive_volume "$(backup_assert_volume "$suffix")" "${PARTIAL}/volumes/${suffix}.tar.gz"
done
for item in instance.json compose.env secrets caddy; do
  [[ -e "${TEMPO_STATE_DIR}/${item}" && ! -L "${TEMPO_STATE_DIR}/${item}" ]] || die "Configuration obligatoire absente ou liée."
  cp -a "${TEMPO_STATE_DIR}/${item}" "${PARTIAL}/config/${item}"
done
chmod -R go-rwx "${PARTIAL}/config"
backup_manifest seal "$PARTIAL" "${BACKUP_WORK}/metadata.json"
backup_manifest verify "$PARTIAL" "$(state_file)" >/dev/null
mv -- "$PARTIAL" "$DEST"
backup_resume
ok "Sauvegarde complète et vérifiée : ${DEST}"
