#!/usr/bin/env bash
# Inventaire sans secrets ; répétition de restauration dans une base *_test
# créée par restore-test.sh, jamais dans une base servie.
set -Eeuo pipefail
umask 077
mode=${1:---check}
[ "$#" -le 1 ] && { [ "$mode" = --check ] || [ "$mode" = --rehearse ]; } \
    || { echo 'Usage: reconstruction-check.sh [--check | --rehearse]' >&2; exit 64; }
shared="$HOME/apps/tempo/shared"
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
for executable in node pnpm systemctl logrotate flock openssl python3 caddy; do
    command -v "$executable" >/dev/null || { echo "Prérequis absent : $executable" >&2; exit 1; }
done
for executable in pg_dump pg_restore psql; do
    [ -x "/usr/lib/postgresql/16/bin/$executable" ] || { echo "PostgreSQL 16 : $executable absent" >&2; exit 1; }
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
systemctl --user show-environment >/dev/null
for file in env.prod env.dev env.staging server-actions-encryption.key mail-action-secret.key sso-secret.key \
    postgres/superuser.pw postgres/tempo_prod.pw postgres/tempo_dev.pw postgres/tempo_staging.pw; do
    [ -s "$shared/$file" ] && [ ! -L "$shared/$file" ] || { echo "Fichier privé absent : $file" >&2; exit 1; }
done
for directory in uploads-prod uploads-dev uploads-staging backups; do
    [ -d "$shared/$directory" ] && [ ! -L "$shared/$directory" ] || { echo "Répertoire absent : $directory" >&2; exit 1; }
done
echo 'Prérequis locaux présents. Valeurs des secrets non affichées.'
if [ "$mode" = --rehearse ]; then
    bash "$scripts/restore-test.sh"
    echo 'Restauration isolée du dump et vérification des uploads réussies.'
fi
