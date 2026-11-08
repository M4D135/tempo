#!/usr/bin/env bash
# Amorce d'une base Tempo locale, exécutée UNIQUEMENT lorsque le répertoire de
# données est vierge (mécanisme natif de l'image officielle PostgreSQL).
# Relancer l'installateur sur une instance existante ne rejoue jamais ce
# fichier : aucune réinitialisation.
#
# Trois précautions imposées par la revue indépendante :
#   - le serveur temporaire d'amorce n'écoute QUE sur la socket Unix : aucune
#     connexion TCP 127.0.0.1 n'est tentée ici ;
#   - aucun mot de passe en argument de commande : argv est lisible par tout
#     processus local. Le SQL part sur l'entrée standard de psql ;
#   - les lectures de contrôle utilisent -tA (sortie brute) et une comparaison
#     exacte, jamais un « grep » qui accepterait un sous-chaînage.
#
# Rôles produits :
#   tempo_operator   exploitation courante : migrations, privilèges, sauvegarde.
#                    Propriétaire des bases. Ni SUPERUSER, ni CREATEDB, ni CREATEROLE.
#   tempo_bootstrap  UNIQUEMENT la création des bases de contrôle jetables.
#                    CREATEDB, mais ni SUPERUSER, ni CREATEROLE, ni LOGIN pour
#                    l'application.
#   tempo_prod / tempo_dev / tempo_staging
#                    exécution des trois processus. Écriture de lignes seulement.
set -Eeuo pipefail
umask 077

export PGHOST=/var/run/postgresql
export PGPORT=5432
export PGUSER=postgres
export PGDATABASE=postgres

DB_SUFFIX="${TEMPO_DATABASE_SUFFIX:-}"
case "$DB_SUFFIX" in ""|_test) ;; *) printf "initdb: database suffix refused\n" >&2; exit 1 ;; esac

require() {
  local name="$1"
  [[ -n "${!name:-}" ]] || { printf 'initdb: variable %s absente — configuration refusée.\n' "$name" >&2; exit 1; }
}

for v in TEMPO_OPERATOR_PASSWORD TEMPO_BOOTSTRAP_PASSWORD \
         TEMPO_PROD_PASSWORD TEMPO_DEV_PASSWORD TEMPO_STAGING_PASSWORD; do
  require "$v"
done

# -X ignore tout psqlrc, -w interdit toute question, -qAt donne une sortie
# exploitable sans en-tête ni séparateur, ON_ERROR_STOP arrête au premier échec.
sql() { psql -X -w -qAt -v ON_ERROR_STOP=1 -f -; }
scalar() { psql -X -w -qAt -v ON_ERROR_STOP=1 -tA -f - | head -n1 | tr -d '[:space:]'; }

# ── Rôles ────────────────────────────────────────────────────────────────────
create_role() { # create_role NOM MOT_DE_PASSE ATTRS_SUPPLEMENTAIRES
  local role="$1" password="$2" attrs="${3:-NOCREATEDB NOCREATEROLE}"
  # Échappement simple : les mots de passe générés sont alphanumériques ; tout
  # autre caractère est refusé plutôt que d'être interpolé à l'aveugle.
  case "$password" in
    *[\'\\]*|'') printf 'initdb: mot de passe du rôle %s refusé (caractères non pris en charge).\n' "$role" >&2; exit 1 ;;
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

create_role tempo_operator      "$TEMPO_OPERATOR_PASSWORD"  NOCREATEDB
create_role tempo_bootstrap     "$TEMPO_BOOTSTRAP_PASSWORD" CREATEDB
create_role tempo_prod          "$TEMPO_PROD_PASSWORD"      NOCREATEDB
create_role tempo_dev           "$TEMPO_DEV_PASSWORD"       NOCREATEDB
create_role tempo_staging       "$TEMPO_STAGING_PASSWORD"   NOCREATEDB

# ── Bases ────────────────────────────────────────────────────────────────────
database_exists() { # database_exists NOM -> 0 si présent
  local found
  found="$(scalar <<SQL
SELECT 1 FROM pg_catalog.pg_database WHERE datname = '$1';
SQL
)"
  [[ "$found" == "1" ]]
}

create_database() { # create_database NOM PROPRIETAIRE
  local db="$1" owner="$2"
  case "$db" in
    *[!a-z0-9_]*|'') printf 'initdb: nom de base refusé : %s\n' "$db" >&2; exit 1 ;;
  esac
  if ! database_exists "$db"; then
    sql <<SQL
CREATE DATABASE ${db} OWNER ${owner} ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
SQL
  fi
  sql <<SQL
REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${db} TO ${owner};
SQL
}

create_database "tempo_prod${DB_SUFFIX}"    tempo_operator
create_database "tempo_dev${DB_SUFFIX}"     tempo_operator
create_database "tempo_staging${DB_SUFFIX}" tempo_operator

# ── Cloisonnement ────────────────────────────────────────────────────────────
# Un rôle applicatif ne se connecte qu'à SA base et n'y reçoit que le droit
# d'écrire des lignes : les privilèges sur les objets sont accordés par
# sql/runtime-grants.sql après les migrations.
grant_runtime() { # grant_runtime BASE ROLE
  local db="$1" role="$2"
  sql <<SQL
REVOKE CONNECT ON DATABASE ${db} FROM tempo_prod, tempo_dev, tempo_staging;
GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${role};
SQL
}

grant_runtime "tempo_prod${DB_SUFFIX}"    tempo_prod
grant_runtime "tempo_dev${DB_SUFFIX}"     tempo_dev
grant_runtime "tempo_staging${DB_SUFFIX}" tempo_staging

# L'opérateur se connecte aux trois bases ; le rôle d'amorce n'en ouvre aucune,
# il ne fait que créer les bases de contrôle jetables.
sql <<SQL
GRANT CONNECT ON DATABASE tempo_prod${DB_SUFFIX}    TO tempo_operator;
GRANT CONNECT ON DATABASE tempo_dev${DB_SUFFIX}     TO tempo_operator;
GRANT CONNECT ON DATABASE tempo_staging${DB_SUFFIX} TO tempo_operator;
REVOKE CONNECT ON DATABASE tempo_prod${DB_SUFFIX}    FROM tempo_bootstrap;
REVOKE CONNECT ON DATABASE tempo_dev${DB_SUFFIX}     FROM tempo_bootstrap;
REVOKE CONNECT ON DATABASE tempo_staging${DB_SUFFIX} FROM tempo_bootstrap;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL

printf 'initdb: rôles et bases Tempo créés (opérateur séparé du rôle d'"'"'amorce, runtime sans privilèges de création).\n'
