#!/usr/bin/env bash
# Restaure réellement le dernier dump PROD dans une base temporaire puis
# exécute des contrôles structurels. Aucun comparatif avec la PROD courante :
# elle peut légitimement avoir reçu des écritures depuis le dump nocturne.

set -Eeuo pipefail
umask 077

restore_expect_empty=0
restore_migrate=0
if [ "$#" -eq 1 ] && [ "$1" = "--expect-empty" ]; then
    restore_expect_empty=1
elif [ "$#" -eq 1 ] && [ "$1" = "--migrate" ]; then
    # Constat X2 : déploiement, depuis la racine du checkout candidat. Les
    # migrations en attente sont rejouées sur la copie restaurée.
    restore_migrate=1
elif [ "$#" -ne 0 ]; then
    echo "usage: restore-test.sh [--expect-empty | --migrate]" >&2
    exit 64
fi

readonly PGBIN=/usr/lib/postgresql/16/bin
readonly PGPORT=55440
readonly SHARED="$HOME/apps/tempo/shared"
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly BACKUP_DIR="$SHARED/backups"
readonly MAX_DUMP_AGE_SECONDS=$((48 * 60 * 60))
readonly TESTDB="tempo_restore_$(date +%Y%m%dT%H%M%S)_$$_test"

[[ "$TESTDB" =~ ^tempo_restore_[0-9]{8}T[0-9]{6}_[0-9]+_test$ ]] \
    || { echo "restore-test: nom de base temporaire invalide" >&2; exit 1; }

for command_name in date find flock mktemp python3 sha256sum sort stat; do
    command -v "$command_name" >/dev/null \
        || { echo "restore-test: commande absente : $command_name" >&2; exit 1; }
done
[ -x "$PGBIN/pg_restore" ] && [ -x "$PGBIN/psql" ] \
    || { echo "restore-test: outils PostgreSQL absents" >&2; exit 1; }

exec 8>"$SHARED/restore-test.lock"
flock -n 8 || { echo "restore-test: un contrôle est déjà en cours" >&2; exit 1; }
# Le dump et les uploads doivent provenir d'une sauvegarde terminée.
exec 7>"$SHARED/backup.lock"
flock -w 300 7 || { echo "restore-test: sauvegarde en cours" >&2; exit 1; }

dump=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'tempo_prod-[0-9]*T[0-9]*.dump' -printf '%T@ %p\n' \
    | sort -nr | sed -n '1p' | cut -d' ' -f2-)
[ -n "$dump" ] || { echo "restore-test: aucun dump PROD" >&2; exit 1; }
[ -s "$dump" ] || { echo "restore-test: dump PROD vide" >&2; exit 1; }
checksum_file="$dump.sha256"
[ -f "$checksum_file" ] || { echo "restore-test: checksum absent" >&2; exit 1; }
dump_age=$(($(date +%s) - $(stat -c %Y "$dump")))
[ "$dump_age" -ge 0 ] && [ "$dump_age" -le "$MAX_DUMP_AGE_SECONDS" ] || {
    echo "restore-test: dernier dump PROD trop ancien (${dump_age}s)" >&2
    exit 1
}
(cd "$BACKUP_DIR" && sha256sum -c "$(basename "$checksum_file")") >/dev/null
"$PGBIN/pg_restore" --list "$dump" >/dev/null

# Extraction réelle dans un dossier unique, jamais dans uploads-prod/dev/staging.
# Les trois archives portent le même horodatage que le dump contrôlé.
dump_name=$(basename "$dump")
snapshot_stamp=${dump_name#tempo_prod-}
snapshot_stamp=${snapshot_stamp%.dump}
[[ "$snapshot_stamp" =~ ^[0-9]{8}T[0-9]{6}$ ]] \
    || { echo "restore-test: horodatage de sauvegarde invalide" >&2; exit 1; }
uploads_stage=$(mktemp -d "$SHARED/restore-uploads-test.XXXXXXXX")
cleanup_uploads() { rm -rf -- "$uploads_stage"; }
trap cleanup_uploads EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for environment in prod dev staging; do
    mkdir -m 700 "$uploads_stage/$environment"
    python3 "$SCRIPT_DIR/backup_artifacts.py" uploads \
        "$BACKUP_DIR/uploads-$environment-$snapshot_stamp.tar.gz" \
        "$environment" "$uploads_stage/$environment"
done

export PGPASSWORD
PGPASSWORD=$(<"$SHARED/postgres/superuser.pw")
psql_su() {
    local database=$1
    shift
    "$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d "$database" \
        -X -v ON_ERROR_STOP=1 -qAt "$@"
}
cleanup() {
    psql_su postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$TESTDB' AND pid <> pg_backend_pid()" >/dev/null 2>&1 || true
    psql_su postgres -c "DROP DATABASE IF EXISTS \"$TESTDB\"" >/dev/null 2>&1 || true
    cleanup_uploads
}
drop_test_database() {
    psql_su postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$TESTDB' AND pid <> pg_backend_pid()" >/dev/null
    psql_su postgres -c "DROP DATABASE \"$TESTDB\"" >/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cleanup
psql_su postgres -c "CREATE DATABASE \"$TESTDB\" OWNER tempo_prod TEMPLATE template0 ENCODING 'UTF8'" >/dev/null
"$PGBIN/pg_restore" --exit-on-error --no-owner --no-privileges \
    -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d "$TESTDB" "$dump" >/dev/null

if [ "$restore_expect_empty" -eq 1 ]; then
    # Une base fraîche n'a pas encore son schéma ou d'organisation. Le dump
    # doit tout de même être réellement restaurable et vide de données métier.
    psql_su "$TESTDB" -c 'SET search_path = public' -f "$SCRIPT_DIR/verify-restored-empty.sql" >/dev/null
    drop_test_database
    cleanup_uploads
    trap - EXIT INT TERM
    echo "restore-test: OK instantané initial réellement restauré, aucune donnée métier, uploads vérifiés en isolation"
    exit 0
fi

if [ "$restore_migrate" -eq 1 ]; then
    [ -d prisma/migrations ] || { echo "restore-test: --migrate se lance depuis la racine du checkout candidat" >&2; exit 1; }
    # La copie est restaurée sans propriétaires (tables du superutilisateur) :
    # la migration s'y applique avec le même compte, mot de passe encodé pour
    # l'URL et passé par l'environnement, jamais en argument.
    su_password=$(printf '%s' "$PGPASSWORD" | python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read(), safe=""))')
    TEMPO_ENV=prod DATABASE_URL="postgresql://tempo_su:$su_password@127.0.0.1:$PGPORT/$TESTDB" \
        pnpm exec prisma migrate deploy >/dev/null \
        || { echo "restore-test: une migration en attente échoue sur la copie des données réelles" >&2; exit 1; }
    unset su_password
fi

table_count=$(psql_su "$TESTDB" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")
[ "$table_count" -ge 20 ] || { echo "restore-test: schéma incomplet ($table_count tables)" >&2; exit 1; }
for table in Organization User Team LeaveRequest LeaveBalanceAccount AuditEvent; do
    exists=$(psql_su "$TESTDB" -c "SELECT to_regclass('public.\"$table\"') IS NOT NULL")
    [ "$exists" = t ] || { echo "restore-test: table $table absente" >&2; exit 1; }
    psql_su "$TESTDB" -c "SELECT count(*) FROM \"$table\"" >/dev/null
done
migrations=$(psql_su "$TESTDB" -c 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')
[ "$migrations" -gt 0 ] || { echo "restore-test: historique de migrations absent" >&2; exit 1; }
organizations=$(psql_su "$TESTDB" -c 'SELECT count(*) FROM "Organization"')
[ "$organizations" -gt 0 ] || { echo "restore-test: aucune organisation restaurée" >&2; exit 1; }

drop_test_database
cleanup_uploads
trap - EXIT INT TERM
echo "restore-test: OK $(basename "$dump"), $table_count tables, $migrations migrations, $organizations organisation(s), uploads PROD/DEV/STAGING extraits et vérifiés en isolation"
