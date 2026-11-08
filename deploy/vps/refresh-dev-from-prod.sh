#!/usr/bin/env bash
# Remplace volontairement DEV par un instantané assaini de PROD.
# PROD reste en ligne et n'est jamais modifiée. Le basculement DEV (base +
# uploads) n'a lieu qu'après restauration, migrations et contrôles en staging.

set -Eeuo pipefail
umask 077

readonly APP_ROOT="$HOME/apps/tempo"
readonly SOURCE_DIR="$APP_ROOT/repo-work"
readonly SHARED="$APP_ROOT/shared"
readonly BACKUP_DIR="$SHARED/backups"
readonly PGBIN=/usr/lib/postgresql/16/bin
readonly PGHOST=127.0.0.1
readonly PGPORT=55440
readonly STAMP=$(date +%Y%m%dT%H%M%S)
readonly STAGING_DB="tempo_dev_refresh_${STAMP}_test"
readonly PREVIOUS_DB="tempo_dev_previous_${STAMP}"
readonly FAILED_DB="tempo_dev_failed_${STAMP}"
readonly PROD_SNAPSHOT="$BACKUP_DIR/tempo_prod-before-dev-refresh-$STAMP.dump"
readonly DEV_UPLOADS_BACKUP="$BACKUP_DIR/uploads-dev-before-refresh-$STAMP.tar.gz"
readonly UPLOADS_PROD="$SHARED/uploads-prod"
readonly UPLOADS_DEV="$SHARED/uploads-dev"
readonly UPLOADS_STAGE="$SHARED/uploads-dev-refresh-$STAMP"
readonly UPLOADS_PREVIOUS="$SHARED/uploads-dev-previous-$STAMP"
readonly UPLOADS_FAILED="$SHARED/uploads-dev-failed-$STAMP"

STAGING_CREATED=0
OLD_DB_RENAMED=0
DB_SWAPPED=0
FAILED_DB_CREATED=0
UPLOAD_STAGE_CREATED=0
UPLOAD_OLD_MOVED=0
UPLOAD_NEW_MOVED=0
DEV_STOPPED=0
DEV_WAS_ACTIVE=0
ROLLBACK_ARMED=0

log() { printf '\n=== %s\n' "$*"; }
die() {
    echo "Erreur : $*" >&2
    if [ "$ROLLBACK_ARMED" -eq 1 ]; then
        ROLLBACK_ARMED=0
        rollback
    fi
    exit 1
}

for command_name in flock rsync tar sha256sum curl git pnpm openssl; do
    command -v "$command_name" >/dev/null || die "commande absente : $command_name"
done
for binary in psql pg_dump pg_restore; do
    [ -x "$PGBIN/$binary" ] || die "binaire PostgreSQL absent : $PGBIN/$binary"
done
for path in \
    "$SOURCE_DIR" \
    "$SOURCE_DIR/deploy/vps/backup.sh" \
    "$APP_ROOT/current/source-commit" \
    "$SHARED/env.prod" \
    "$SHARED/env.dev" \
    "$SHARED/postgres/superuser.pw" \
    "$SHARED/postgres/tempo_prod.pw" \
    "$SHARED/postgres/tempo_dev.pw"; do
    [ -e "$path" ] || die "prérequis absent : $path"
done
[ -z "$(git -C "$SOURCE_DIR" status --porcelain=v1)" ] \
    || die "le checkout de déploiement contient des modifications locales"
source_commit=$(git -C "$SOURCE_DIR" rev-parse HEAD)
release_commit=$(<"$APP_ROOT/current/source-commit")
[ "$source_commit" = "$release_commit" ] \
    || die "le checkout ($source_commit) ne correspond pas à la release active ($release_commit)"
[ -d "$UPLOADS_PROD" ] && [ ! -L "$UPLOADS_PROD" ] \
    || die "uploads PROD absents ou symboliques"
[ -d "$UPLOADS_DEV" ] && [ ! -L "$UPLOADS_DEV" ] \
    || die "uploads DEV absents ou symboliques"
mkdir -p "$BACKUP_DIR"
for transient_path in "$UPLOADS_STAGE" "$UPLOADS_PREVIOUS" "$UPLOADS_FAILED"; do
    [ ! -e "$transient_path" ] || die "chemin temporaire déjà présent : $transient_path"
done

# Verrou partagé avec install.sh : aucune migration/release concurrente.
exec 9>"$SHARED/maintenance.lock"
flock -n 9 || die "une maintenance Tempo est déjà en cours"

readonly SU_PASSWORD=$(<"$SHARED/postgres/superuser.pw")
readonly PROD_PASSWORD=$(<"$SHARED/postgres/tempo_prod.pw")
readonly DEV_PASSWORD=$(<"$SHARED/postgres/tempo_dev.pw")

psql_su() {
    local database=$1
    shift
    PGPASSWORD="$SU_PASSWORD" "$PGBIN/psql" \
        -X -qAt -v ON_ERROR_STOP=1 \
        -h "$PGHOST" -p "$PGPORT" -U tempo_su -d "$database" "$@"
}

database_exists() {
    local database=$1
    local result
    # psql ne substitue pas toujours ses variables dans une commande passée
    # avec -c. L'entrée standard garantit ici l'échappement littéral :'…'.
    result=$(psql_su postgres -v target_db="$database" <<'SQL'
SELECT 1 FROM pg_database WHERE datname = :'target_db';
SQL
)
    [ "$result" = "1" ]
}

drop_temporary_database() {
    local database=$1
    case "$database" in
        tempo_dev_refresh_*_test|tempo_dev_previous_*|tempo_dev_failed_*) ;;
        *) die "suppression de base refusée : $database" ;;
    esac
    psql_su postgres -c "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE)"
}

remove_refresh_directory() {
    local directory=$1
    case "$directory" in
        "$SHARED"/uploads-dev-refresh-*|\
        "$SHARED"/uploads-dev-previous-*|\
        "$SHARED"/uploads-dev-failed-*) ;;
        *) die "suppression de dossier refusée : $directory" ;;
    esac
    [ ! -e "$directory" ] || rm -rf -- "$directory"
}

wait_for_dev() {
    for _ in $(seq 1 30); do
        if curl -fsS -m 3 http://127.0.0.1:3401/api/health \
            | grep -q '"environment":"dev"'; then
            return 0
        fi
        sleep 1
    done
    return 1
}

rollback() {
    trap - ERR INT TERM
    set +e
    echo "Échec : restauration automatique de l'ancienne DEV…" >&2

    if [ "$DEV_STOPPED" -eq 1 ]; then
        systemctl --user stop tempo-dev.service >/dev/null 2>&1
    fi

    if [ "$DB_SWAPPED" -eq 1 ]; then
        # tempo_dev désigne ici exclusivement le clone qui vient d'être posé.
        # On le renomme au lieu de le supprimer avant d'avoir restauré l'ancien.
        if [ "$OLD_DB_RENAMED" -ne 1 ] || ! database_exists "$PREVIOUS_DB"; then
            echo "Rollback DB automatique refusé : ancienne DEV introuvable." >&2
            return 1
        fi
        psql_su postgres -c \
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='tempo_dev' AND pid <> pg_backend_pid()" \
            >/dev/null
        if ! psql_su postgres -c "ALTER DATABASE tempo_dev RENAME TO \"$FAILED_DB\""; then
            echo "Rollback DB automatique refusé : clone DEV impossible à préserver." >&2
            return 1
        fi
        DB_SWAPPED=0
        FAILED_DB_CREATED=1
    elif [ "$STAGING_CREATED" -eq 1 ] && database_exists "$STAGING_DB"; then
        drop_temporary_database "$STAGING_DB"
        STAGING_CREATED=0
    fi

    if [ "$OLD_DB_RENAMED" -eq 1 ] && database_exists "$PREVIOUS_DB"; then
        if ! psql_su postgres -c "ALTER DATABASE \"$PREVIOUS_DB\" RENAME TO tempo_dev"; then
            # Dernier filet : remettre le clone préservé sous le nom live.
            if [ "$FAILED_DB_CREATED" -eq 1 ]; then
                if psql_su postgres -c "ALTER DATABASE \"$FAILED_DB\" RENAME TO tempo_dev"; then
                    FAILED_DB_CREATED=0
                    DB_SWAPPED=1
                else
                    echo "Le clone est conservé sous le nom $FAILED_DB." >&2
                fi
            fi
            echo "Rollback DB incomplet : intervention manuelle requise." >&2
            return 1
        fi
        OLD_DB_RENAMED=0
    fi
    if [ "$FAILED_DB_CREATED" -eq 1 ] && database_exists "$FAILED_DB"; then
        drop_temporary_database "$FAILED_DB"
        FAILED_DB_CREATED=0
    fi

    if [ "$UPLOAD_NEW_MOVED" -eq 1 ] && [ -d "$UPLOADS_DEV" ]; then
        mv -- "$UPLOADS_DEV" "$UPLOADS_FAILED"
        UPLOAD_NEW_MOVED=0
    fi
    if [ "$UPLOAD_OLD_MOVED" -eq 1 ] && [ -d "$UPLOADS_PREVIOUS" ]; then
        mv -- "$UPLOADS_PREVIOUS" "$UPLOADS_DEV"
        UPLOAD_OLD_MOVED=0
    fi
    remove_refresh_directory "$UPLOADS_STAGE"
    remove_refresh_directory "$UPLOADS_FAILED"

    if [ "$DEV_STOPPED" -eq 1 ] && [ "$DEV_WAS_ACTIVE" -eq 1 ]; then
        systemctl --user start tempo-dev.service
        if ! wait_for_dev; then
            echo "DEV restaurée mais sa santé doit être vérifiée manuellement." >&2
        fi
    fi
}

on_error() {
    local status=$1 line=$2
    echo "Commande interrompue à la ligne $line (code $status)." >&2
    rollback
    exit "$status"
}
trap 'on_error $? $LINENO' ERR
trap 'on_error 130 $LINENO' INT
trap 'on_error 143 $LINENO' TERM
ROLLBACK_ARMED=1

env_value() {
    local file=$1 key=$2 count value
    count=$(grep -c "^${key}=" "$file" || true)
    [ "$count" -eq 1 ] || die "$key doit apparaître exactement une fois dans $file"
    value=$(sed -n "s/^${key}=//p" "$file")
    [ -n "$value" ] || die "$key est vide dans $file"
    printf '%s' "$value"
}

prod_url=$(env_value "$SHARED/env.prod" DATABASE_URL)
dev_url=$(env_value "$SHARED/env.dev" DATABASE_URL)
prod_environment=$(env_value "$SHARED/env.prod" TEMPO_ENV)
dev_environment=$(env_value "$SHARED/env.dev" TEMPO_ENV)
prod_uploads=$(env_value "$SHARED/env.prod" UPLOADS_DIR)
dev_uploads=$(env_value "$SHARED/env.dev" UPLOADS_DIR)
prod_cookie=$(env_value "$SHARED/env.prod" SESSION_COOKIE_NAME)
dev_cookie=$(env_value "$SHARED/env.dev" SESSION_COOKIE_NAME)
prod_base_url=$(env_value "$SHARED/env.prod" APP_BASE_URL)
dev_base_url=$(env_value "$SHARED/env.dev" APP_BASE_URL)

[[ "$prod_url" =~ ^postgresql://tempo_prod:[^@]+@127\.0\.0\.1:55440/tempo_prod$ ]] \
    || die "DATABASE_URL prod ne cible pas exactement tempo_prod en local"
[[ "$dev_url" =~ ^postgresql://tempo_dev:[^@]+@127\.0\.0\.1:55440/tempo_dev$ ]] \
    || die "DATABASE_URL dev ne cible pas exactement tempo_dev en local"
[ "$prod_environment" = prod ] || die "env.prod doit contenir TEMPO_ENV=prod"
[ "$dev_environment" = dev ] || die "env.dev doit contenir TEMPO_ENV=dev"
[ "$prod_uploads" = "$UPLOADS_PROD" ] || die "UPLOADS_DIR prod inattendu"
[ "$dev_uploads" = "$UPLOADS_DEV" ] || die "UPLOADS_DIR dev inattendu"
[ "$prod_cookie" = tempo_session ] || die "cookie de session PROD inattendu"
[ "$dev_cookie" = tempo_dev_session ] || die "cookie de session DEV inattendu"
[ "$prod_base_url" = https://tempo.estrasse.fr ] || die "APP_BASE_URL prod inattendue"
[ "$dev_base_url" = https://tempo.estrasse.fr ] || die "APP_BASE_URL dev inattendue"

database_exists tempo_prod || die "base tempo_prod absente"
database_exists tempo_dev || die "base tempo_dev absente"
database_exists "$STAGING_DB" && die "base de staging déjà présente"
database_exists "$PREVIOUS_DB" && die "base de rollback déjà présente"
database_exists "$FAILED_DB" && die "base d'échec déjà présente"
systemctl --user cat tempo-dev.service >/dev/null \
    || die "tempo-dev.service n'est pas installée"

log "Durcissement des accès aux deux bases"
psql_su postgres <<'SQL'
REVOKE CONNECT, TEMPORARY ON DATABASE tempo_prod FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE tempo_dev FROM PUBLIC;
REVOKE ALL PRIVILEGES ON DATABASE tempo_prod FROM tempo_dev;
REVOKE ALL PRIVILEGES ON DATABASE tempo_dev FROM tempo_prod;
GRANT CONNECT, TEMPORARY ON DATABASE tempo_prod TO tempo_prod;
GRANT CONNECT, TEMPORARY ON DATABASE tempo_dev TO tempo_dev;
SQL

log "Sauvegarde complète préalable"
bash "$SOURCE_DIR/deploy/vps/backup.sh"
latest_prod_dump=$(find "$BACKUP_DIR" -maxdepth 1 -type f \
    -name 'tempo_prod-[0-9]*T[0-9]*.dump' -print | sort | tail -n 1)
latest_dev_dump=$(find "$BACKUP_DIR" -maxdepth 1 -type f \
    -name 'tempo_dev-[0-9]*T[0-9]*.dump' -print | sort | tail -n 1)
[ -n "$latest_prod_dump" ] && [ -n "$latest_dev_dump" ] \
    || die "dumps préalables introuvables"
for dump_file in "$latest_prod_dump" "$latest_dev_dump"; do
    [ -s "$dump_file" ] && [ -s "$dump_file.sha256" ] \
        || die "dump incomplet : $dump_file"
    sha256sum -c "$dump_file.sha256"
    "$PGBIN/pg_restore" --list "$dump_file" >/dev/null
done

# Copie dédiée, sans propriétaires ni ACL de PROD, conservée pour audit/retour.
PGPASSWORD="$PROD_PASSWORD" "$PGBIN/pg_dump" \
    -h "$PGHOST" -p "$PGPORT" -U tempo_prod -d tempo_prod \
    --format=custom --no-owner --no-privileges --file="$PROD_SNAPSHOT"
sha256sum "$PROD_SNAPSHOT" >"$PROD_SNAPSHOT.sha256"
"$PGBIN/pg_restore" --list "$PROD_SNAPSHOT" >/dev/null

tar -C "$SHARED" -czf "$DEV_UPLOADS_BACKUP" uploads-dev
sha256sum "$DEV_UPLOADS_BACKUP" >"$DEV_UPLOADS_BACKUP.sha256"
tar -tzf "$DEV_UPLOADS_BACKUP" >/dev/null

log "Préparation isolée de la future base DEV"
psql_su postgres -c \
    "CREATE DATABASE \"$STAGING_DB\" OWNER tempo_dev TEMPLATE template0 ENCODING 'UTF8'"
STAGING_CREATED=1
psql_su postgres -c "REVOKE CONNECT, TEMPORARY ON DATABASE \"$STAGING_DB\" FROM PUBLIC"
psql_su postgres -c "GRANT CONNECT, TEMPORARY ON DATABASE \"$STAGING_DB\" TO tempo_dev"

PGPASSWORD="$DEV_PASSWORD" "$PGBIN/pg_restore" \
    -h "$PGHOST" -p "$PGPORT" -U tempo_dev -d "$STAGING_DB" \
    --no-owner --no-privileges --exit-on-error "$PROD_SNAPSHOT"

staging_url="${dev_url%/tempo_dev}/$STAGING_DB"
# Constat X7 : la copie DEV ne garde ni identités, ni mots de passe, ni textes
# libres. Tous les comptes DEV reçoivent un mot de passe propre à DEV, créé une
# fois hors dépôt (mode 600) et jamais affiché ; le compte plateforme garde son
# courriel pour être retrouvé.
dev_password_file="$HOME/.config/tempo/dev-password"
if [ ! -s "$dev_password_file" ]; then
    install -d -m 700 "$HOME/.config/tempo"
    (umask 077; openssl rand -base64 32 | tr -d '/+=\n' | cut -c1-24 >"$dev_password_file")
fi
# Le compte admin local de développement a un secret PROPRE, distinct du mot de
# passe DEV commun : une fuite du second ne doit pas ouvrir la porte d'admin.
dev_admin_password_file="$HOME/.config/tempo/dev-admin-password"
if [ ! -s "$dev_admin_password_file" ]; then
    install -d -m 700 "$HOME/.config/tempo"
    (umask 077; openssl rand -base64 32 | tr -d '/+=\n' | cut -c1-24 >"$dev_admin_password_file")
fi
if cmp -s "$dev_password_file" "$dev_admin_password_file"; then
    echo "REFUS : le secret du compte admin local doit différer du mot de passe DEV commun." >&2
    exit 1
fi
platform_admin_email=$(grep '^TEMPO_PLATFORM_ADMIN_EMAIL=' "$SHARED/env.prod" | cut -d= -f2- || true)
dev_admin_login=$(grep '^TEMPO_DEV_ADMIN_LOGIN=' "$SHARED/env.dev" | cut -d= -f2- || true)
dev_admin_login=${dev_admin_login:-admin}
dev_admin_org=$(grep '^TEMPO_DEV_ADMIN_ORG=' "$SHARED/env.dev" | cut -d= -f2- || true)
(
    cd "$SOURCE_DIR"
    TEMPO_ENV=dev DATABASE_URL="$staging_url" \
        APP_BASE_URL="$dev_base_url" \
        UPLOADS_DIR="$UPLOADS_STAGE" SESSION_COOKIE_NAME=tempo_dev_refresh_session \
        pnpm exec prisma migrate deploy
    TEMPO_ENV=dev DATABASE_URL="$staging_url" \
        APP_BASE_URL="$dev_base_url" \
        UPLOADS_DIR="$UPLOADS_STAGE" SESSION_COOKIE_NAME=tempo_dev_refresh_session \
        pnpm exec tsx scripts/migrate-acl.ts
    TEMPO_ENV=dev DATABASE_URL="$staging_url" \
        APP_BASE_URL="$dev_base_url" \
        UPLOADS_DIR="$UPLOADS_STAGE" SESSION_COOKIE_NAME=tempo_dev_refresh_session \
        TEMPO_DEV_PASSWORD="$(<"$dev_password_file")" TEMPO_PLATFORM_ADMIN_EMAIL="$platform_admin_email" \
        TEMPO_DEV_ADMIN_LOGIN="$dev_admin_login" \
        TEMPO_DEV_ADMIN_PASSWORD="$(<"$dev_admin_password_file")" \
        TEMPO_DEV_ADMIN_ORG="$dev_admin_org" \
        pnpm exec tsx scripts/anonymize-dev-copy.ts
)
log "Copie DEV anonymisée ; mot de passe commun des comptes DEV : $dev_password_file (mode 600) ; secret admin local : $dev_admin_password_file (mode 600)"

# Aucun jeton PROD ne doit devenir valable sur DEV, même si les noms de cookies
# sont différents. Les abonnements ICS sont eux aussi des secrets persistants.
PGPASSWORD="$DEV_PASSWORD" "$PGBIN/psql" \
    -X -qAt -v ON_ERROR_STOP=1 \
    -h "$PGHOST" -p "$PGPORT" -U tempo_dev -d "$STAGING_DB" <<'SQL'
BEGIN;
DELETE FROM "Session";
DELETE FROM "CalendarSubscription";
DO $$ BEGIN
  IF to_regclass('public."EmailOutbox"') IS NOT NULL THEN
    DELETE FROM "EmailOutbox";
  END IF;
END $$;
COMMIT;
SQL

entity_counts() {
    local database=$1
    psql_su "$database" -c \
        'SELECT (SELECT count(*) FROM "Organization"), (SELECT count(*) FROM "User"), (SELECT count(*) FROM "LeaveRequest")'
}
prod_counts=$(entity_counts tempo_prod)
staging_counts=$(entity_counts "$STAGING_DB")
[ "$prod_counts" = "$staging_counts" ] \
    || die "contrôle de volumétrie refusé (PROD=$prod_counts, staging=$staging_counts)"
token_counts=$(psql_su "$STAGING_DB" -c \
    'SELECT (SELECT count(*) FROM "Session"), (SELECT count(*) FROM "CalendarSubscription"), (SELECT count(*) FROM "EmailOutbox")')
[ "$token_counts" = "0|0|0" ] || die "les jetons ou emails PROD n'ont pas tous été purgés"

log "Préparation isolée des uploads DEV"
mkdir "$UPLOADS_STAGE"
UPLOAD_STAGE_CREATED=1
rsync -a --delete -- "$UPLOADS_PROD/" "$UPLOADS_STAGE/"
# Les photos de profil sont des données personnelles : aucune ne passe en DEV.
rm -rf -- "$UPLOADS_STAGE/avatars"

if systemctl --user is-active --quiet tempo-dev.service; then
    DEV_WAS_ACTIVE=1
fi

log "Bascule atomique de DEV"
systemctl --user stop tempo-dev.service
DEV_STOPPED=1
psql_su postgres -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='tempo_dev' AND pid <> pg_backend_pid()" \
    >/dev/null
psql_su postgres -c "ALTER DATABASE tempo_dev RENAME TO \"$PREVIOUS_DB\""
OLD_DB_RENAMED=1
psql_su postgres -c "ALTER DATABASE \"$STAGING_DB\" RENAME TO tempo_dev"
STAGING_CREATED=0
DB_SWAPPED=1

mv -- "$UPLOADS_DEV" "$UPLOADS_PREVIOUS"
UPLOAD_OLD_MOVED=1
mv -- "$UPLOADS_STAGE" "$UPLOADS_DEV"
UPLOAD_STAGE_CREATED=0
UPLOAD_NEW_MOVED=1

# Le nom définitif a changé : réappliquer explicitement les privilèges attendus.
psql_su postgres <<'SQL'
REVOKE CONNECT, TEMPORARY ON DATABASE tempo_dev FROM PUBLIC;
REVOKE ALL PRIVILEGES ON DATABASE tempo_dev FROM tempo_prod;
GRANT CONNECT, TEMPORARY ON DATABASE tempo_dev TO tempo_dev;
SQL

systemctl --user start tempo-dev.service
wait_for_dev

# La nouvelle DEV a répondu avec TEMPO_ENV=dev : le rollback automatique peut
# être désarmé. Les sauvegardes restent, seuls les temporaires sont nettoyés.
trap - ERR INT TERM
ROLLBACK_ARMED=0
DEV_STOPPED=0
if ! drop_temporary_database "$PREVIOUS_DB"; then
    echo "Avertissement : ancienne base DEV conservée : $PREVIOUS_DB" >&2
fi
if ! remove_refresh_directory "$UPLOADS_PREVIOUS"; then
    echo "Avertissement : anciens uploads DEV conservés : $UPLOADS_PREVIOUS" >&2
fi

log "DEV remplacée par PROD et assainie"
# Preuve d'anonymisation consommée par install.sh avant tout retrait du Basic Auth
# de DEV : sans elle, la copie de PROD resterait protégée uniquement par la popup.
(
    umask 077
    install -d -m 700 "$HOME/.config/tempo"
    printf 'database=tempo_dev\nat=%s\nanonymized=1\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$HOME/.config/tempo/dev-anonymized.stamp"
)
echo "Base : tempo_dev ($prod_counts)"
echo "Sessions et abonnements calendrier : 0"
echo "Sauvegarde DB : $PROD_SNAPSHOT"
echo "Sauvegarde uploads DEV : $DEV_UPLOADS_BACKUP"
