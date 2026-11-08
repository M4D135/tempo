#!/usr/bin/env bash
# Sauvegarde périodique vérifiable : PostgreSQL + uploads PROD/DEV/STAGING.
# Rétention locale : 30 jours, en gardant toujours les trois derniers jeux
# vérifiés de chaque famille (constat X5).

set -Eeuo pipefail
umask 077

readonly APP_ROOT="$HOME/apps/tempo"
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SHARED="$APP_ROOT/shared"
readonly BACKUP_DIR="$SHARED/backups"
# TEMPO_PGBIN, BACKUP_MIN_FREE_KB : substituables pour les tests seulement.
readonly PGBIN=${TEMPO_PGBIN:-/usr/lib/postgresql/16/bin}
readonly KEEP_VERIFIED=3
readonly MIN_FREE_KB=${BACKUP_MIN_FREE_KB:-1048576}
readonly PGPORT=55440
readonly STAMP=$(date +%Y%m%dT%H%M%S)

if [ "${1:-}" = "--restore-uploads" ]; then
    shift
    exec "$SCRIPT_DIR/restore-uploads.sh" "$@"
fi
[ "$#" -eq 0 ] || { echo "usage: backup.sh [--restore-uploads prod|dev|staging archive]" >&2; exit 2; }

for command_name in flock sha256sum tar; do
    command -v "$command_name" >/dev/null \
        || { echo "backup: commande absente : $command_name" >&2; exit 1; }
done
[ -x "$PGBIN/pg_dump" ] && [ -x "$PGBIN/pg_restore" ] \
    || { echo "backup: outils PostgreSQL absents" >&2; exit 1; }

install -d -m 700 "$BACKUP_DIR"

# Empêche le timer et un rafraîchissement manuel PROD → DEV d’écrire le même
# instantané en parallèle.
exec 8>"$SHARED/backup.lock"
flock -w 300 8 || { echo "backup: verrou indisponible" >&2; exit 1; }

# Constat X5 : un passage interrompu ne laisse aucun fichier partiel.
partials=()
remove_partials() {
    local file
    for file in ${partials[@]+"${partials[@]}"}; do rm -f -- "$file"; done
}
trap remove_partials EXIT
# Restes d'un passage antérieur tué avant son trap (verrou tenu : aucun autre
# passage n'écrit en ce moment).
find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.partial' -delete

# Purge AVANT le dump, pour qu'un disque plein ne s'auto-entretienne pas : au
# delà de 30 jours, sauf les trois derniers jeux vérifiés de chaque famille.
purge_expired() {
    local family file kept
    for family in tempo_prod tempo_dev tempo_staging uploads-prod uploads-dev uploads-staging; do
        kept=0
        while IFS= read -r file; do
            [ -f "$file" ] || continue
            if [ -s "$file.sha256" ] && [ "$kept" -lt "$KEEP_VERIFIED" ]; then
                kept=$((kept + 1))
                continue
            fi
            [ -z "$(find "$file" -mtime +30 -print)" ] || rm -f -- "$file" "$file.sha256"
        done < <(ls -1t "$BACKUP_DIR/$family"-[0-9]*T[0-9]*.dump "$BACKUP_DIR/$family"-[0-9]*T[0-9]*.tar.gz 2>/dev/null || true)
    done
    # Copies faites avant un rafraîchissement DEV (dump PROD
    # tempo_prod-before-dev-refresh-*, uploads DEV uploads-dev-before-refresh-*,
    # voir refresh-dev-from-prod.sh) et sommes orphelines : 30 jours.
    find "$BACKUP_DIR" -maxdepth 1 -type f \
        \( -name '*-before-dev-refresh-*' -o -name 'uploads-*-before-refresh-*' \) \
        -mtime +30 -delete
    for file in "$BACKUP_DIR"/*.sha256; do
        [ -f "$file" ] && [ ! -e "${file%.sha256}" ] && rm -f -- "$file"
    done
    return 0
}
purge_expired

# Garde d'espace : au moins le double du dernier jeu, et jamais moins de 1 Gio.
last_set_kb=0
for family in tempo_prod tempo_dev tempo_staging uploads-prod uploads-dev uploads-staging; do
    newest=$(ls -1t "$BACKUP_DIR/$family"-[0-9]*T[0-9]*.dump "$BACKUP_DIR/$family"-[0-9]*T[0-9]*.tar.gz 2>/dev/null | sed -n '1p' || true)
    [ -z "$newest" ] || last_set_kb=$((last_set_kb + $(du -k "$newest" | cut -f1)))
done
need_kb=$((last_set_kb * 2))
[ "$need_kb" -ge "$MIN_FREE_KB" ] || need_kb=$MIN_FREE_KB
free_kb=$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 { print $4 }')
[ "$free_kb" -ge "$need_kb" ] || {
    echo "backup: espace disque insuffisant ($free_kb Kio libres, $need_kb Kio requis)" >&2
    exit 1
}

dump() {
    local role=$1 db=$2
    local password output partial
    password=$(<"$SHARED/postgres/$role.pw")
    output="$BACKUP_DIR/$db-$STAMP.dump"
    partial="$output.partial"
    partials+=("$partial")
    # Mot de passe hors de la ligne de commande (visible dans /proc).
    PGPASSWORD="$password" "$PGBIN/pg_dump" \
        -h 127.0.0.1 -p "$PGPORT" -U "$role" -d "$db" \
        -Fc -f "$partial"
    "$PGBIN/pg_restore" --list "$partial" >/dev/null
    mv -- "$partial" "$output"
    sha256sum "$output" >"$output.sha256"
    sha256sum -c "$output.sha256" >/dev/null
    chmod 600 "$output" "$output.sha256"
}

archive_uploads() {
    local environment=$1
    local source_name="uploads-$environment"
    local source="$SHARED/$source_name"
    local output="$BACKUP_DIR/$source_name-$STAMP.tar.gz"
    local partial="$output.partial"
    partials+=("$partial")
    [ -d "$source" ] && [ ! -L "$source" ] \
        || { echo "backup: dossier $source absent ou symbolique" >&2; exit 1; }
    tar -C "$SHARED" -czf "$partial" "$source_name"
    tar -tzf "$partial" >/dev/null
    mv -- "$partial" "$output"
    sha256sum "$output" >"$output.sha256"
    sha256sum -c "$output.sha256" >/dev/null
    chmod 600 "$output" "$output.sha256"
}

dump tempo_prod tempo_prod
dump tempo_dev tempo_dev
dump tempo_staging tempo_staging
archive_uploads prod
archive_uploads dev
archive_uploads staging

# Rétention après succès aussi : artefact et somme de contrôle expirent ensemble.
purge_expired

echo "backup: OK bases + uploads PROD/DEV/STAGING ($STAMP)"
