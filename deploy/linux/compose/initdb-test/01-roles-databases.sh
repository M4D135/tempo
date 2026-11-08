#!/usr/bin/env bash
# Amorce de la pile de TEST jetable. Comme en production, ce fichier ne
# s'exécute que sur un volume de données vierge : le harnais crée toujours un
# volume neuf et le détruit à la fin.
#
# Exigences appliquées :
#   - bases obligatoirement suffixées _test, atteintes en 127.0.0.1 par les
#     conteneurs applicatifs (espace réseau partagé avec le conteneur postgres) ;
#   - aucune connexion TCP pendant l'amorce : le serveur temporaire n'écoute que
#     sur la socket Unix ;
#   - aucun mot de passe en argument de commande.
set -Eeuo pipefail
umask 077

export PGHOST=/var/run/postgresql
export PGPORT=5432
export PGUSER=postgres
export PGDATABASE=postgres

require() {
  local name="$1"
  [[ -n "${!name:-}" ]] || { printf 'initdb-test: variable %s absente — configuration refusée.\n' "$name" >&2; exit 1; }
}

for v in TEMPO_OPERATOR_PASSWORD TEMPO_BOOTSTRAP_PASSWORD TEMPO_APP_PASSWORD; do
  require "$v"
done

sql() { psql -X -w -qAt -v ON_ERROR_STOP=1 -f -; }
scalar() { psql -X -w -qAt -v ON_ERROR_STOP=1 -tA -f - | head -n1 | tr -d '[:space:]'; }

create_role() { # create_role NOM MOT_DE_PASSE ATTRS
  local role="$1" password="$2" attrs="${3:-NOCREATEDB NOCREATEROLE}"
  case "$password" in
    *[\'\\]*|'') printf 'initdb-test: mot de passe du rôle %s refusé.\n' "$role" >&2; exit 1 ;;
  esac
  sql <<SQL
DO \$\$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
    ALTER ROLE ${role} WITH LOGIN PASSWORD '${password}';
  ELSE
    CREATE ROLE ${role} WITH LOGIN PASSWORD '${password}';
  END IF;
END
\$\$;
ALTER ROLE ${role} NOSUPERUSER ${attrs} NOREPLICATION NOBYPASSRLS;
SQL
}

create_role tempo_operator_test  "$TEMPO_OPERATOR_PASSWORD"  NOCREATEDB
create_role tempo_bootstrap_test "$TEMPO_BOOTSTRAP_PASSWORD" CREATEDB
create_role tempo_app_test       "$TEMPO_APP_PASSWORD"       NOCREATEDB

database_exists() {
  local found
  found="$(scalar <<SQL
SELECT 1 FROM pg_catalog.pg_database WHERE datname = '$1';
SQL
)"
  [[ "$found" == "1" ]]
}

# Suffixe _test obligatoire : un nom sans suffixe est refusé ici déjà, avant
# même la garde du produit.
create_database() { # create_database NOM
  local db="$1"
  [[ "$db" =~ ^[a-z][a-z0-9_]*_test$ ]] \
    || { printf 'initdb-test: nom de base de test refusé : %s\n' "$db" >&2; exit 1; }
  if ! database_exists "$db"; then
    sql <<SQL
CREATE DATABASE ${db} OWNER tempo_operator_test ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
SQL
  fi
  sql <<SQL
REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${db} TO tempo_operator_test, tempo_app_test;
REVOKE CONNECT ON DATABASE ${db} FROM tempo_bootstrap_test;
SQL
}

create_database tempo_prod_test
create_database tempo_dev_test
create_database tempo_staging_test

sql <<SQL
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL

printf 'initdb-test: bases _test créées, runtime sans privilèges de création.\n'
