#!/usr/bin/env bash
# Restauration explicite d’une archive uploads créée par backup.sh.
# Exemple :
#   TEMPO_CONFIRM_UPLOAD_RESTORE=dev ./backup.sh --restore-uploads \
#     dev "$HOME/apps/tempo/shared/backups/uploads-dev-....tar.gz"

set -Eeuo pipefail
umask 077

readonly APP_ROOT="$HOME/apps/tempo"
readonly SHARED="$APP_ROOT/shared"
readonly BACKUP_DIR="$SHARED/backups"
readonly STAMP=$(date +%Y%m%dT%H%M%S)

[ "$#" -eq 2 ] \
    || { echo "usage: restore-uploads.sh prod|dev|staging archive.tar.gz" >&2; exit 2; }
readonly ENVIRONMENT=$1
readonly REQUESTED_ARCHIVE=$2
case "$ENVIRONMENT" in
    prod|dev|staging) ;;
    *) echo "environnement refusé : $ENVIRONMENT" >&2; exit 2 ;;
esac
[ "${TEMPO_CONFIRM_UPLOAD_RESTORE:-}" = "$ENVIRONMENT" ] || {
    echo "confirmation requise : TEMPO_CONFIRM_UPLOAD_RESTORE=$ENVIRONMENT" >&2
    exit 2
}

for command_name in awk curl find flock grep realpath seq sha256sum sleep systemctl tar wc; do
    command -v "$command_name" >/dev/null \
        || { echo "restauration: commande absente : $command_name" >&2; exit 1; }
done

readonly ARCHIVE=$(realpath -e "$REQUESTED_ARCHIVE")
readonly BACKUP_ROOT=$(realpath -e "$BACKUP_DIR")
case "$ARCHIVE" in
    "$BACKUP_ROOT"/uploads-"$ENVIRONMENT"-[0-9]*T[0-9]*.tar.gz) ;;
    *) echo "archive hors périmètre ou mauvais environnement" >&2; exit 1 ;;
esac
[ -s "$ARCHIVE.sha256" ] \
    || { echo "somme de contrôle absente" >&2; exit 1; }
read -r expected_hash expected_file <"$ARCHIVE.sha256"
[[ "$expected_hash" =~ ^[0-9a-fA-F]{64}$ ]] \
    && [ "$expected_file" = "$ARCHIVE" ] \
    && [ "$(wc -l <"$ARCHIVE.sha256")" -eq 1 ] \
    || { echo "somme de contrôle mal formée ou hors périmètre" >&2; exit 1; }
sha256sum -c "$ARCHIVE.sha256"
tar -tzf "$ARCHIVE" >/dev/null

readonly SOURCE_NAME="uploads-$ENVIRONMENT"
# Une archive générée par Tempo ne peut contenir ni chemin absolu, ni remontée,
# ni autre racine, ni lien symbolique/dur.
while IFS= read -r entry; do
    case "$entry" in
        "$SOURCE_NAME"|"$SOURCE_NAME/"|"$SOURCE_NAME"/*) ;;
        *) echo "entrée archive refusée : $entry" >&2; exit 1 ;;
    esac
    case "/$entry/" in
        */../*) echo "remontée de chemin refusée" >&2; exit 1 ;;
    esac
done < <(tar -tzf "$ARCHIVE")
if tar -tvzf "$ARCHIVE" | awk 'substr($1,1,1) ~ /[lh]/ { found=1 } END { exit !found }'; then
    echo "archive contenant un lien refusée" >&2
    exit 1
fi

readonly LIVE="$SHARED/$SOURCE_NAME"
readonly STAGE="$SHARED/$SOURCE_NAME-restore-$STAMP"
readonly PREVIOUS="$SHARED/$SOURCE_NAME-before-restore-$STAMP"
case "$ENVIRONMENT" in
    prod) readonly SERVICE=tempo.service PORT=3400 ;;
    dev) readonly SERVICE=tempo-dev.service PORT=3401 ;;
    staging) readonly SERVICE=tempo-staging.service PORT=3402 ;;
esac

[ -d "$LIVE" ] && [ ! -L "$LIVE" ] \
    || { echo "dossier live absent ou symbolique" >&2; exit 1; }
[ ! -e "$STAGE" ] && [ ! -e "$PREVIOUS" ] \
    || { echo "chemin de restauration déjà présent" >&2; exit 1; }

exec 9>"$SHARED/maintenance.lock"
flock -n 9 || { echo "maintenance Tempo déjà en cours" >&2; exit 1; }

restore_complete=0
service_touched=0
rollback_restore() {
    local status=$?
    trap - EXIT INT TERM
    if [ "$restore_complete" -ne 1 ]; then
        if [ -d "$PREVIOUS" ]; then
            systemctl --user stop "$SERVICE" || true
            if [ -e "$LIVE" ] && [ ! -e "$STAGE" ]; then
                mv -- "$LIVE" "$STAGE" || true
            fi
            if [ ! -e "$LIVE" ]; then
                mv -- "$PREVIOUS" "$LIVE" || true
            fi
        fi
        if [ -d "$STAGE" ] && [ ! -L "$STAGE" ]; then
            rm -rf -- "$STAGE"
        fi
        # Le service peut avoir été arrêté juste avant que le premier renommage
        # échoue (ou qu'un signal arrive). Son redémarrage ne dépend donc jamais
        # de l'existence de PREVIOUS : cette existence ne prouve pas à elle seule
        # que l'arrêt a, ou n'a pas, eu lieu.
        if [ "$service_touched" -eq 1 ]; then
            systemctl --user start "$SERVICE" || true
        fi
    fi
    exit "$status"
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap rollback_restore EXIT

mkdir -m 700 "$STAGE"
tar -xzf "$ARCHIVE" -C "$STAGE" --strip-components=1 \
    --no-same-owner --no-same-permissions
if find "$STAGE" -type l -print -quit | grep -q .; then
    rm -rf -- "$STAGE"
    echo "lien extrait refusé" >&2
    exit 1
fi
find "$STAGE" -type d -exec chmod 700 {} +
find "$STAGE" -type f -exec chmod 600 {} +

# Armer le redémarrage avant l'arrêt ferme aussi la fenêtre d'interruption entre
# le retour de systemctl et l'affectation d'un indicateur de phase.
service_touched=1
systemctl --user stop "$SERVICE"
mv -- "$LIVE" "$PREVIOUS"
mv -- "$STAGE" "$LIVE"
if ! systemctl --user start "$SERVICE"; then
    echo "restauration annulée : service en échec" >&2
    exit 1
fi

healthy=0
for _ in $(seq 1 30); do
    if curl -fsS -m 3 "http://127.0.0.1:$PORT/api/health" \
        | grep -q "\"environment\":\"$ENVIRONMENT\""; then
        healthy=1
        break
    fi
    sleep 1
done
if [ "$healthy" -ne 1 ]; then
    echo "restauration annulée : contrôle de santé en échec" >&2
    exit 1
fi

restore_complete=1
trap - EXIT INT TERM
rm -rf -- "$PREVIOUS"
echo "uploads $ENVIRONMENT restaurés et vérifiés depuis $ARCHIVE"
