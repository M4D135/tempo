#!/usr/bin/env bash
# Copie hors site facultative : aucune connexion sans activation ET paramètres.
set -Eeuo pipefail
umask 077

case "${TEMPO_OFFSITE_ENABLED:-0}" in
    0) echo "backup-offsite: désactivé (aucun transfert)"; exit 0 ;;
    1) ;;
    *) echo "backup-offsite: TEMPO_OFFSITE_ENABLED doit valoir 0 ou 1" >&2; exit 2 ;;
esac

readonly SHARED="${TEMPO_BACKUP_SHARED_DIR:-$HOME/apps/tempo/shared}"
readonly BACKUP_DIR="$SHARED/backups"
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly REMOTE_HOST="${TEMPO_OFFSITE_HOST:-}"
readonly REMOTE_DIR="${TEMPO_OFFSITE_DIR:-}"
readonly RECIPIENT="${TEMPO_OFFSITE_RECIPIENT:-}"

# Valeurs interpolées dans une commande SSH : syntaxe délibérément restreinte.
# L'hôte peut être un alias ~/.ssh/config, jamais une commande ou une option.
[[ "$REMOTE_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9._@-]*$ ]] \
    || { echo "backup-offsite: hôte SSH explicite manquant ou invalide" >&2; exit 2; }
[[ "$REMOTE_DIR" =~ ^/[a-zA-Z0-9_./-]+$ ]] && [ "$REMOTE_DIR" != / ] \
    && [[ "/$REMOTE_DIR/" != *"/../"* ]] && [[ "/$REMOTE_DIR/" != *"/./"* ]] \
    || { echo "backup-offsite: dossier distant absolu manquant ou invalide" >&2; exit 2; }
[[ "$RECIPIENT" =~ ^age1[a-z0-9]{50,100}$ ]] \
    || { echo "backup-offsite: destinataire public age manquant ou invalide" >&2; exit 2; }

for command_name in age cp date flock mktemp python3 sha256sum ssh tar; do
    command -v "$command_name" >/dev/null \
        || { echo "backup-offsite: commande absente : $command_name" >&2; exit 1; }
done
[ -d "$SHARED" ] && [ ! -L "$SHARED" ] && [ -d "$BACKUP_DIR" ] && [ ! -L "$BACKUP_DIR" ] \
    || { echo "backup-offsite: dossiers locaux absents ou symboliques" >&2; exit 1; }

exec 8>"$SHARED/backup-offsite.lock"
flock -n 8 || { echo "backup-offsite: un transfert est déjà en cours" >&2; exit 1; }
stage=$(mktemp -d "$SHARED/backup-offsite.XXXXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Ne lit pas un instantané en cours de création ou de rotation.
exec 7>"$SHARED/backup.lock"
flock -w 300 7 || { echo "backup-offsite: sauvegarde locale en cours" >&2; exit 1; }
stamp=$(python3 "$SCRIPT_DIR/backup_artifacts.py" snapshot "$BACKUP_DIR")
[[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}$ ]] \
    || { echo "backup-offsite: instantané invalide" >&2; exit 1; }
dump_name="tempo_prod-$stamp.dump"
uploads_name="uploads-prod-$stamp.tar.gz"
mkdir -m 700 "$stage/payload"
cp -- "$BACKUP_DIR/$dump_name" "$BACKUP_DIR/$uploads_name" "$stage/payload/"
flock -u 7
(
    cd "$stage/payload"
    sha256sum "$dump_name" "$uploads_name" >SHA256SUMS
    sha256sum -c SHA256SUMS >/dev/null
)

# Le flux ne quitte la machine qu'après chiffrement complet réussi.
# La clé privée de déchiffrement n'est ni attendue ni lue sur le VPS.
tar -C "$stage/payload" -cf - "$dump_name" "$uploads_name" SHA256SUMS \
    | age --encrypt --recipient "$RECIPIENT" --output "$stage/encrypted.age"
[ -s "$stage/encrypted.age" ] || { echo "backup-offsite: chiffrement vide" >&2; exit 1; }
cipher_hash=$(sha256sum "$stage/encrypted.age")
cipher_hash=${cipher_hash%% *}
[[ "$cipher_hash" =~ ^[0-9a-f]{64}$ ]] || exit 1
filename="tempo-prod-$stamp-${cipher_hash:0:16}.tar.age"

# Dossier de réception approuvé et hôte déjà connu obligatoires. Un échec SHA
# supprime le partiel ; aucun fichier final ni succès local ne sont alors publiés.
remote_command=$(cat <<REMOTE
set -eu
umask 077
destination='$REMOTE_DIR'
filename='$filename'
expected='$cipher_hash'
mkdir -p -- "\$destination"
[ -d "\$destination" ] && [ ! -L "\$destination" ]
cd -- "\$destination"
partial=\$(mktemp '.tempo-offsite.XXXXXXXX')
checksum_partial=\$(mktemp '.tempo-checksum.XXXXXXXX')
trap 'rm -f -- "\$partial" "\$checksum_partial"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cat >"\$partial"
printf '%s  %s\n' "\$expected" "\$partial" | sha256sum -c - >/dev/null
[ ! -e "\$filename" ] && [ ! -L "\$filename" ]
[ ! -e "\$filename.sha256" ] && [ ! -L "\$filename.sha256" ]
mv -- "\$partial" "\$filename"
printf '%s  %s\n' "\$expected" "\$filename" >"\$checksum_partial"
mv -- "\$checksum_partial" "\$filename.sha256"
sha256sum -c "\$filename.sha256" >/dev/null
printf 'TEMPO_OFFSITE_OK %s\n' "\$expected"
REMOTE
)
ack=$(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    "$REMOTE_HOST" "$remote_command" <"$stage/encrypted.age")
[ "$ack" = "TEMPO_OFFSITE_OK $cipher_hash" ] \
    || { echo "backup-offsite: accusé de réception distant invalide" >&2; exit 1; }

python3 - "$SHARED" "$stamp" "$REMOTE_HOST" "$REMOTE_DIR" "$filename" "$cipher_hash" <<'PY'
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
shared, stamp, host, directory, filename, digest = sys.argv[1:]
state = {
    "completedAt": datetime.now(timezone.utc).isoformat(), "snapshot": stamp,
    "host": host, "directory": directory, "filename": filename, "sha256": digest,
}
descriptor, temporary = tempfile.mkstemp(prefix=".offsite-success.", dir=shared)
try:
    with os.fdopen(descriptor, "w") as stream:
        json.dump(state, stream)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, Path(shared) / "backup-offsite-last-success.json")
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY
echo "backup-offsite: OK $filename (SHA-256 distant vérifié)"
