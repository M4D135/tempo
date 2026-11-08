#!/usr/bin/env bash
# Installation / mise à jour de Tempo sur le VPS (compte ddd, sans root).
# Mise à jour : code + migrations, sans réparation des données métier.
# À lancer depuis la racine du dépôt synchronisé :
#   ~/apps/tempo/repo-work/deploy/vps/install.sh
# Premier provisionnement uniquement : ajouter --initialize-prod (base vierge).
#
# Étapes : cluster PostgreSQL 16 utilisateur (55440) → bases tempo_prod/tempo_dev/tempo_staging
# → fichiers env strictement séparés → build standalone unique → release
# horodatée + lien current → migrations → services dev/prod → vhost → santé HTTP.

set -Eeuo pipefail
umask 077

# Ré-exécution une seule fois dans un scope borné ; un marqueur hérité seul
# ne suffit jamais à contourner les limites.
if [ -z "${TEMPO_INSTALL_SCOPE:-}" ]; then
    exec bash "$(dirname -- "${BASH_SOURCE[0]}")/run-in-scope.sh" bash "$0" "$@"
fi
case "$TEMPO_INSTALL_SCOPE" in tempo-install-*.scope) ;; *) echo 'Scope invalide.' >&2; exit 1;; esac
grep -Fq "/$TEMPO_INSTALL_SCOPE" /proc/self/cgroup \
    || { echo 'Le déploiement ne tourne pas dans son scope de ressources.' >&2; exit 1; }
command -v logrotate >/dev/null || { echo 'Prérequis administrateur : installer logrotate.' >&2; exit 1; }

readonly APP_ROOT="$HOME/apps/tempo"
readonly SOURCE_DIR="$APP_ROOT/repo-work"
readonly SHARED="$APP_ROOT/shared"
readonly PGBIN=/usr/lib/postgresql/16/bin
readonly PGDATA="$SHARED/postgres/data"
readonly PGPORT=55440
readonly UNIT_DIR="$HOME/.config/systemd/user"
readonly CADDY_SHARED="$HOME/apps/caddy-shared"

log() { printf '\n=== %s\n' "$*"; }

[ -d "$SOURCE_DIR" ] || { echo "Source absente : $SOURCE_DIR" >&2; exit 1; }
cd "$SOURCE_DIR"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || { echo "Source Git invalide : $SOURCE_DIR" >&2; exit 1; }
[ -z "$(git status --porcelain=v1)" ] \
    || { echo "Le checkout de déploiement contient des modifications locales." >&2; exit 1; }
SOURCE_COMMIT=$(git rev-parse --verify 'HEAD^{commit}')
readonly SOURCE_COMMIT
source deploy/vps/deployment-data.sh
tempo_parse_install_args "$@"

assert_source_unchanged() {
    [ "$(git rev-parse --verify 'HEAD^{commit}')" = "$SOURCE_COMMIT" ] \
        || { echo "Le commit source a changé pendant le déploiement." >&2; exit 1; }
    [ -z "$(git status --porcelain=v1)" ] \
        || { echo "Le checkout a changé pendant le déploiement." >&2; git status --short >&2; exit 1; }
}

if [ -e "$SHARED/env.demo" ] \
   || [ -e "$SHARED/uploads-demo" ] \
   || [ -e "$SHARED/postgres/tempo_demo.pw" ]; then
    echo "Migration requise : retirer env.demo, uploads-demo et tempo_demo.pw avant l'installation." >&2
    exit 1
fi

mkdir -p "$SHARED"/{postgres,log,uploads-prod,uploads-dev,uploads-staging,retired} "$APP_ROOT/releases" "$UNIT_DIR" \
         "$CADDY_SHARED/vhosts.d"
chmod 700 "$SHARED/log"
chmod 700 "$SHARED/uploads-prod" "$SHARED/uploads-dev" "$SHARED/uploads-staging"

# Un rafraîchissement PROD → DEV et un déploiement ne doivent jamais modifier
# simultanément le lien current, les migrations ou le service DEV.
exec 9>"$SHARED/maintenance.lock"
flock -n 9 || { echo "Une maintenance Tempo est déjà en cours." >&2; exit 1; }

# L'ancienne instance publique /demo doit être arrêtée avant toute opération
# sur la base qui lui était associée. L'unité est archivée plus bas.
systemctl --user disable --now tempo-demo.service >/dev/null 2>&1 || true
if systemctl --user is-active --quiet tempo-demo.service; then
    echo "Arrêt de tempo-demo.service impossible : installation refusée." >&2
    exit 1
fi

# ── 1. Cluster PostgreSQL utilisateur ───────────────────────────────────────
if [ ! -f "$PGDATA/PG_VERSION" ]; then
    log "Initialisation du cluster PostgreSQL 16 (port $PGPORT)"
    SU_PW=$(openssl rand -base64 24)
    printf '%s' "$SU_PW" >"$SHARED/postgres/superuser.pw"
    chmod 600 "$SHARED/postgres/superuser.pw"
    "$PGBIN/initdb" -D "$PGDATA" -U tempo_su --auth=scram-sha-256 \
        --pwfile="$SHARED/postgres/superuser.pw" -E UTF8 --locale=C.UTF-8 -k
    {
        echo "port = $PGPORT"
        echo "listen_addresses = '127.0.0.1'"
        echo "unix_socket_directories = '$SHARED/postgres'"
        echo "max_connections = 60"
        echo "timezone = 'UTC'"
        echo "log_timezone = 'UTC'"
    } >>"$PGDATA/postgresql.conf"
fi

log "Unité tempo-postgres"
cp deploy/vps/tempo-postgres.service "$UNIT_DIR/"
systemctl --user daemon-reload
systemctl --user enable --now tempo-postgres.service
for i in $(seq 1 30); do
    "$PGBIN/pg_isready" -h 127.0.0.1 -p "$PGPORT" -q && break
    sleep 1
done
"$PGBIN/pg_isready" -h 127.0.0.1 -p "$PGPORT" -q

# ── 2. Rôles et bases ───────────────────────────────────────────────────────
export PGPASSWORD="$(cat "$SHARED/postgres/superuser.pw")"
psql_su() { "$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

if [ "$(psql_su -c "SELECT 1 FROM pg_database WHERE datname='tempo_demo'")" = "1" ] \
   || [ "$(psql_su -c "SELECT 1 FROM pg_roles WHERE rolname='tempo_demo'")" = "1" ]; then
    echo "Migration requise : sauvegarder puis renommer tempo_demo en tempo_dev avant l'installation." >&2
    exit 1
fi

ensure_db() {
    local role=$1 db=$2 pwfile="$SHARED/postgres/$1.pw"
    if [ ! -f "$pwfile" ]; then
        # hex uniquement : le mot de passe est inséré dans une URL de connexion
        openssl rand -hex 24 | tr -d '\n' >"$pwfile"
        chmod 600 "$pwfile"
    fi
    local pw; pw=$(cat "$pwfile")
    if [ "$(psql_su -c "SELECT 1 FROM pg_roles WHERE rolname='$role'")" != "1" ]; then
        psql_su -c "CREATE ROLE $role LOGIN PASSWORD '$pw'"
    else
        psql_su -c "ALTER ROLE $role LOGIN PASSWORD '$pw'"
    fi
    if [ "$(psql_su -c "SELECT 1 FROM pg_database WHERE datname='$db'")" != "1" ]; then
        psql_su -c "CREATE DATABASE $db OWNER $role"
    fi
    psql_su -c "ALTER ROLE $role SET timezone TO 'UTC'"
    psql_su -c "ALTER DATABASE $db SET timezone TO 'UTC'"
}
log "Bases tempo_prod / tempo_dev / tempo_staging"
ensure_db tempo_prod tempo_prod
ensure_db tempo_dev tempo_dev
ensure_db tempo_staging tempo_staging
# Paramètres applicables aux nouvelles connexions, sans conversion des données.
psql_su -c "ALTER SYSTEM SET timezone TO 'UTC'"
psql_su -c "ALTER SYSTEM SET log_timezone TO 'UTC'"
psql_su -c "SELECT pg_reload_conf()"

# Aucun rôle applicatif ne doit pouvoir se connecter à l'autre base par le
# privilège PostgreSQL PUBLIC (accordé par défaut à la création).
psql_su -c "REVOKE CONNECT, TEMPORARY ON DATABASE tempo_prod FROM PUBLIC"
psql_su -c "REVOKE CONNECT, TEMPORARY ON DATABASE tempo_dev FROM PUBLIC"
psql_su -c "REVOKE CONNECT, TEMPORARY ON DATABASE tempo_staging FROM PUBLIC"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_prod FROM tempo_dev"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_dev FROM tempo_prod"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_prod FROM tempo_staging"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_staging FROM tempo_prod"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_dev FROM tempo_staging"
psql_su -c "REVOKE ALL PRIVILEGES ON DATABASE tempo_staging FROM tempo_dev"
psql_su -c "GRANT CONNECT, TEMPORARY ON DATABASE tempo_prod TO tempo_prod"
psql_su -c "GRANT CONNECT, TEMPORARY ON DATABASE tempo_dev TO tempo_dev"
psql_su -c "GRANT CONNECT, TEMPORARY ON DATABASE tempo_staging TO tempo_staging"
unset PGPASSWORD

# ── 3. Fichiers d'environnement ─────────────────────────────────────────────
ensure_env() {
    local file=$1 role=$2 db=$3 extra=$4
    if [ ! -f "$file" ]; then
        {
            echo "DATABASE_URL=postgresql://$role:$(cat "$SHARED/postgres/$role.pw")@127.0.0.1:$PGPORT/$db"
            printf '%s\n' "$extra"
        } >"$file"
        chmod 600 "$file"
        echo "créé : $file"
    fi
}
log "Fichiers d'environnement"
ensure_env "$SHARED/env.prod" tempo_prod tempo_prod \
"TEMPO_ENV=prod
APP_BASE_URL=https://tempo.estrasse.fr
UPLOADS_DIR=$SHARED/uploads-prod
SESSION_COOKIE_NAME=tempo_session
LOG_LEVEL=info"
ensure_env "$SHARED/env.dev" tempo_dev tempo_dev \
"TEMPO_ENV=dev
APP_BASE_URL=https://tempo.estrasse.fr
UPLOADS_DIR=$SHARED/uploads-dev
SESSION_COOKIE_NAME=tempo_dev_session
LOG_LEVEL=info"
ensure_env "$SHARED/env.staging" tempo_staging tempo_staging \
"TEMPO_ENV=staging
APP_BASE_URL=https://tempo.estrasse.fr
UPLOADS_DIR=$SHARED/uploads-staging
SESSION_COOKIE_NAME=tempo_staging_session
LOG_LEVEL=info"

ensure_env_key() {
    local file=$1 key=$2 value=$3
    if ! grep -q "^${key}=" "$file"; then
        printf '%s=%s\n' "$key" "$value" >>"$file"
    fi
}

set_env_key() {
    local file=$1 key=$2 value=$3
    if grep -q "^${key}=" "$file"; then
        sed -i "s|^${key}=.*|${key}=${value}|" "$file"
    else
        printf '%s=%s\n' "$key" "$value" >>"$file"
    fi
}

# Identité plateforme explicite. L'ajout idempotent couvre aussi les fichiers
# d'environnement créés par une ancienne release.
ensure_env_key "$SHARED/env.prod" TEMPO_PLATFORM_ADMIN_EMAIL admin@estrasse.fr
# Retire l'ancienne variable commerciale sans jamais en afficher la valeur.
sed -i '/^TEMPO_SALES_EMAIL=/d' "$SHARED/env.prod" "$SHARED/env.dev"
set_env_key "$SHARED/env.prod" TEMPO_ENV prod
set_env_key "$SHARED/env.prod" TEMPO_JOB_CONTROL systemd
set_env_key "$SHARED/env.prod" APP_BASE_URL https://tempo.estrasse.fr
set_env_key "$SHARED/env.prod" UPLOADS_DIR "$SHARED/uploads-prod"
set_env_key "$SHARED/env.prod" SESSION_COOKIE_NAME tempo_session
set_env_key "$SHARED/env.dev" TEMPO_ENV dev
set_env_key "$SHARED/env.dev" APP_BASE_URL https://tempo.estrasse.fr
set_env_key "$SHARED/env.dev" UPLOADS_DIR "$SHARED/uploads-dev"
set_env_key "$SHARED/env.dev" SESSION_COOKIE_NAME tempo_dev_session
set_env_key "$SHARED/env.staging" TEMPO_ENV staging
set_env_key "$SHARED/env.staging" APP_BASE_URL https://tempo.estrasse.fr
set_env_key "$SHARED/env.staging" UPLOADS_DIR "$SHARED/uploads-staging"
set_env_key "$SHARED/env.staging" SESSION_COOKIE_NAME tempo_staging_session

# Autorité d'identité commune DEV/PROD. Seules les valeurs NON secrètes sont posées
# ici, et par défaut en mode « local » : le comportement historique est conservé
# tant que l'exploitant n'a pas provisionné, hors dépôt, le mode partagé, l'URL en
# boucle locale et les deux jetons distincts (jeton de lecture côté DEV, jeton
# d'hôte côté PROD). Ce script ne génère et n'écrit aucun jeton.
ensure_env_key "$SHARED/env.prod" TEMPO_IDENTITY_AUTHORITY local
ensure_env_key "$SHARED/env.dev" TEMPO_IDENTITY_AUTHORITY local
ensure_env_key "$SHARED/env.staging" TEMPO_IDENTITY_AUTHORITY local
ensure_env_key "$SHARED/env.dev" TEMPO_DEV_ADMIN_LOGIN admin
# Organisation d'accueil des ouvertures automatiques (ligne DEV vierge sans droits
# hérités) pour une personne authentifiée auprès de l'autorité mais sans compte DEV.
# Vide = ouverture désactivée (échec fermé) ; la valeur est un slug ou un identifiant
# d'organisation de DEV, jamais un choix du navigateur.
ensure_env_key "$SHARED/env.dev" TEMPO_DEV_SELF_PROVISION_ORG ""

# Le secret HMAC des liens de décision par email est dédié, stable entre les
# releases et commun aux trois runtimes. Il n'est jamais dérivé d'une valeur
# publique, d'un secret de session ou d'une valeur par défaut dans le code.
mail_action_secret_file="$SHARED/mail-action-secret.key"
if [ ! -s "$mail_action_secret_file" ]; then
    openssl rand -base64 32 | tr -d '\n' >"$mail_action_secret_file"
fi
chmod 600 "$mail_action_secret_file"
mail_action_secret=$(cat "$mail_action_secret_file")
mail_action_secret_bytes=$(printf '%s' "$mail_action_secret" | openssl base64 -d -A 2>/dev/null | wc -c)
[ "$mail_action_secret_bytes" -eq 32 ] \
    || { echo "Secret des décisions email invalide (32 octets décodés requis)." >&2; exit 1; }
set_env_key "$SHARED/env.prod" MAIL_ACTION_SECRET "$mail_action_secret"
set_env_key "$SHARED/env.dev" MAIL_ACTION_SECRET "$mail_action_secret"
set_env_key "$SHARED/env.staging" MAIL_ACTION_SECRET "$mail_action_secret"

# Clé de chiffrement au repos du secret client SSO (constat S7) : dédiée,
# stable entre les releases, commune aux trois runtimes, jamais affichée.
sso_secret_key_file="$SHARED/sso-secret.key"
if [ ! -s "$sso_secret_key_file" ]; then
    openssl rand -base64 32 | tr -d '\n' >"$sso_secret_key_file"
fi
chmod 600 "$sso_secret_key_file"
sso_secret_key=$(cat "$sso_secret_key_file")
sso_secret_key_bytes=$(printf '%s' "$sso_secret_key" | openssl base64 -d -A 2>/dev/null | wc -c)
[ "$sso_secret_key_bytes" -eq 32 ] \
    || { echo "Clé de chiffrement SSO invalide (32 octets décodés requis)." >&2; exit 1; }
set_env_key "$SHARED/env.prod" SSO_SECRET_KEY "$sso_secret_key"
set_env_key "$SHARED/env.dev" SSO_SECRET_KEY "$sso_secret_key"
set_env_key "$SHARED/env.staging" SSO_SECRET_KEY "$sso_secret_key"

# Une clé Server Actions stable évite que les onglets ouverts avant un
# déploiement deviennent inutilisables après la bascule de release. Elle est
# créée une seule fois, jamais affichée, et injectée au build comme au runtime.
action_key_file="$SHARED/server-actions-encryption.key"
if [ ! -s "$action_key_file" ]; then
    openssl rand -base64 32 | tr -d '\n' >"$action_key_file"
fi
chmod 600 "$action_key_file"
action_key=$(cat "$action_key_file")
action_key_bytes=$(printf '%s' "$action_key" | openssl base64 -d -A 2>/dev/null | wc -c)
[ "$action_key_bytes" -eq 32 ] \
    || { echo "Clé Server Actions invalide (32 octets décodés requis)." >&2; exit 1; }
set_env_key "$SHARED/env.prod" NEXT_SERVER_ACTIONS_ENCRYPTION_KEY "$action_key"
set_env_key "$SHARED/env.dev" NEXT_SERVER_ACTIONS_ENCRYPTION_KEY "$action_key"
set_env_key "$SHARED/env.staging" NEXT_SERVER_ACTIONS_ENCRYPTION_KEY "$action_key"

# ── 4. Dépendances + builds ─────────────────────────────────────────────────
if [ "$tempo_provision_only" -eq 1 ]; then
    log "Provisionnement terminé : aucun seed, migration, build ou démarrage applicatif. Restaurer avant l'installation normale."
    exit 0
fi

log "pnpm install"
pnpm install --frozen-lockfile

# Lecture seule avant la porte qualité et avant toute migration de base servie.
prod_url=$(grep '^DATABASE_URL=' "$SHARED/env.prod" | cut -d= -f2-)
[ -n "$prod_url" ] || { echo "DATABASE_URL PROD absente." >&2; exit 1; }
tempo_check_production_state

log "Génération du client Prisma"
pnpm prisma generate
# Prisma 7 peut réécrire avec des espaces finaux les fichiers que la nouvelle
# version du schéma vient de toucher. Ne normaliser que les fichiers qui
# diffèrent réellement du commit : les anciens modèles en contiennent encore
# dans leur représentation Git historique.
while IFS= read -r -d '' generated_file; do
    perl -pi -e 's/[ \t]+$//' "$generated_file"
done < <(git diff --name-only -z -- src/generated/prisma)
[ -z "$(git status --porcelain=v1)" ] \
    || { echo "Le client Prisma généré diffère du commit source." >&2; git status --short >&2; exit 1; }

# La base DEV visible est migrée avant validation, mais les tests d'intégration
# utilisent plus bas une base éphémère afin de ne jamais toucher ses données.
dev_url=$(grep '^DATABASE_URL=' "$SHARED/env.dev" | cut -d= -f2-)
[ -n "$dev_url" ] || { echo "DATABASE_URL DEV absente." >&2; exit 1; }
log "Migrations (dev privé, avant tests d'intégration)"
TEMPO_ENV=dev DATABASE_URL="$dev_url" pnpm exec prisma migrate deploy

# ── 4bis. Porte qualité — rien ne passe en prod sans suite verte ─────────────
# Constat X2 : une migration nouvelle (absente de PROD) doit rester additive,
# pour que l'ancien code serve le nouveau schéma pendant la bascule et après
# un retour arrière. Exception : marqueur « -- tempo:migration-destructive ».
if [ "$tempo_initialize_prod" -eq 0 ]; then
    log "Porte qualité : migrations nouvelles additives"
    applied_migrations=$(mktemp)
    PGPASSWORD="$(<"$SHARED/postgres/superuser.pw")" \
        "$PGBIN/psql" -X -qAt -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d tempo_prod \
        -c 'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL' >"$applied_migrations"
    if ! node scripts/check-migrations.mjs --applied "$applied_migrations"; then
        rm -f -- "$applied_migrations"
        exit 1
    fi
    rm -f -- "$applied_migrations"
fi

# Avis de sécurité des dépendances de production (constat X8) : un avis haut
# ou critique arrête le déploiement. Dérogation d'urgence tracée, sur le modèle
# de TEMPO_SKIP_GATE, pour qu'un avis publié un vendredi ne bloque pas un
# correctif urgent : TEMPO_SKIP_AUDIT=1.
if [ "${TEMPO_SKIP_AUDIT:-0}" = "1" ]; then
    log "AUDIT DES DÉPENDANCES SAUTÉ (TEMPO_SKIP_AUDIT=1) — dérogation tracée"
    printf 'audit=skipped %s\n' "$(date -Is)" > "$APP_ROOT/.last-audit"
else
    log "Porte qualité : avis de sécurité des dépendances de production"
    pnpm audit --prod --audit-level high
    printf 'audit=passed %s\n' "$(date -Is)" > "$APP_ROOT/.last-audit"
fi

# Convention AGENTS.md rendue exécutable : typecheck + lint + tests unitaires
# et d'intégration DOIVENT être verts avant le build de production.
# Dérogation d'urgence (incident, hotfix validé ailleurs) : TEMPO_SKIP_GATE=1
# — elle est tracée dans la release pour audit.
if [ "${TEMPO_SKIP_GATE:-0}" = "1" ]; then
    log "PORTE QUALITÉ SAUTÉE (TEMPO_SKIP_GATE=1) — dérogation tracée dans la release"
    printf 'gate=skipped\n' > "$APP_ROOT/.last-gate"
else
    log "Porte qualité : typecheck"
    pnpm typecheck
    log "Porte qualité : lint"
    pnpm lint

    # Les tests d'intégration ont besoin des fixtures DEV, mais ne doivent pas
    # écrire dans la base servie sur le port 3401. Ils s'exécutent dans une base
    # éphémère, migrée et seedée, détruite même si la suite échoue ou est coupée.
    # Le sandbox d'identité n'accepte qu'un nom de base strictement [a-z0-9_] :
    # le séparateur « T » d'un horodatage ISO ferait refuser les quatre suites
    # concernées dès leur chargement. L'horodatage est donc posé sans séparateur.
    gate_db="tempo_gate_$(date +%Y%m%d%H%M%S)_$$_test"
    [[ "$gate_db" =~ ^tempo_gate_[0-9]{14}_[0-9]+_test$ ]] \
        || { echo "Nom de base de test invalide." >&2; exit 1; }
    # Contrat du sandbox, revérifié ici : un nom rejeté plus bas l'est ici aussi.
    [[ "$gate_db" =~ ^[a-z0-9_]+$ ]] \
        || { echo "Nom de base de test invalide : [a-z0-9_] attendu." >&2; exit 1; }
    gate_url="${dev_url%%\?*}"
    gate_url="${gate_url%/*}/$gate_db"
    drop_gate_db() {
        PGPASSWORD="$(<"$SHARED/postgres/superuser.pw")" \
            "$PGBIN/psql" -X -qAt -v ON_ERROR_STOP=1 \
            -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d postgres \
            -c "DROP DATABASE IF EXISTS \"$gate_db\" WITH (FORCE)" >/dev/null
    }
    cleanup_gate_db() {
        drop_gate_db >/dev/null 2>&1 || true
    }
    trap cleanup_gate_db EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    cleanup_gate_db
    PGPASSWORD="$(<"$SHARED/postgres/superuser.pw")" \
        "$PGBIN/psql" -X -qAt -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d postgres \
        -c "CREATE DATABASE \"$gate_db\" OWNER tempo_dev TEMPLATE template0 ENCODING 'UTF8'"
    log "Porte qualité : base d'intégration éphémère"
    TEMPO_ENV=dev DATABASE_URL="$gate_url" pnpm exec prisma migrate deploy
    TEMPO_ENV=dev DATABASE_URL="$gate_url" pnpm db:seed
    log "Porte qualité : tests (unitaires + intégration)"
    # Les scénarios de remise à zéro créent leurs propres bases jetables et
    # séparent le rôle applicatif du rôle opérateur. Ce secret n'est transmis
    # qu'au processus de tests, jamais aux services ni à leurs fichiers env.
    reset_test_operator_url=$(python3 - "$SHARED/postgres/superuser.pw" "$PGPORT" "$gate_db" <<'PY'
import pathlib, sys, urllib.parse
password = pathlib.Path(sys.argv[1]).read_text().strip()
print('postgresql://tempo_su:' + urllib.parse.quote(password, safe='')
      + '@127.0.0.1:' + sys.argv[2] + '/' + sys.argv[3])
PY
    )
    TEMPO_ENV=dev DATABASE_URL="$gate_url" \
        TEMPO_RESET_TEST_OPERATOR_URL="$reset_test_operator_url" \
        TEMPO_RESET_TEST_PGBIN="$PGBIN" pnpm test
    unset reset_test_operator_url
    drop_gate_db
    trap - EXIT INT TERM
    printf 'gate=passed\n' > "$APP_ROOT/.last-gate"
fi

assert_source_unchanged
log "Build PRODUCTION unique"
rm -rf .next
TEMPO_ENV=prod MAIL_ACTION_SECRET="$mail_action_secret" NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$action_key" pnpm build
assert_source_unchanged
TS=$(date +%Y%m%dT%H%M%S)
RELEASE="$APP_ROOT/releases/$TS"
mkdir -p "$RELEASE/prod"
cp -a .next/standalone/. "$RELEASE/prod/"
mkdir -p "$RELEASE/prod/.next"
cp -a .next/static "$RELEASE/prod/.next/static"
rm -rf "$RELEASE/prod/public"
cp -a public "$RELEASE/prod/public"
mkdir -p "$RELEASE/deploy"
cp -a deploy/vps "$RELEASE/deploy/vps"
printf '%s\n' "$SOURCE_COMMIT" >"$RELEASE/source-commit"
cp "$APP_ROOT/.last-gate" "$RELEASE/gate-status" 2>/dev/null || printf 'gate=unknown\n' > "$RELEASE/gate-status"

[ -f "$RELEASE/prod/server.js" ] || { echo "server.js introuvable dans la release prod" >&2; exit 1; }

# Les parcours critiques utilisent exactement le standalone qui sera activé,
# sur une nouvelle base éphémère. Un échec arrête avant toute migration PROD.
if [ "${TEMPO_SKIP_GATE:-0}" != "1" ]; then
    log "Porte navigateur : artefact de production, desktop et mobile"
    trap cleanup_gate_db EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    cleanup_gate_db
    PGPASSWORD="$(<"$SHARED/postgres/superuser.pw")" \
        "$PGBIN/psql" -X -qAt -v ON_ERROR_STOP=1 \
        -h 127.0.0.1 -p "$PGPORT" -U tempo_su -d postgres \
        -c "CREATE DATABASE \"$gate_db\" OWNER tempo_dev TEMPLATE template0 ENCODING 'UTF8'"
    TEMPO_ENV=dev DATABASE_URL="$gate_url" pnpm exec prisma migrate deploy
    TEMPO_ENV=dev DATABASE_URL="$gate_url" E2E_DATABASE_URL="$gate_url" \
        E2E_BASE_URL=http://127.0.0.1:3119 E2E_STANDALONE_DIR="$RELEASE/prod" \
        pnpm exec playwright test --grep @release
    drop_gate_db
    trap - EXIT INT TERM
    printf 'gate=passed\nbrowser=passed\n' > "$RELEASE/gate-status"
fi

# ── 5. Migrations de schéma (données administrées préservées) ────────────────
staging_url=$(grep '^DATABASE_URL=' "$SHARED/env.staging" | cut -d= -f2-)

log "Migrations (staging)"
TEMPO_ENV=staging DATABASE_URL="$staging_url" pnpm exec prisma migrate deploy

# Le déploiement refuse de toucher au schéma PROD si l'instantané pré-release
# n'a pas été créé, contrôlé par checksum puis restauré dans une base isolée.
log "Sauvegarde et restauration de contrôle pré-migration PROD"
bash deploy/vps/backup.sh
if [ "$tempo_initialize_prod" -eq 1 ]; then
    bash deploy/vps/restore-test.sh --expect-empty
else
    # Constat X2 : les migrations en attente sont d'abord rejouées sur la copie
    # restaurée ; une migration qui casse sur les données réelles s'arrête ici.
    bash deploy/vps/restore-test.sh --migrate
fi

log "Migrations (prod)"
TEMPO_ENV=prod DATABASE_URL="$prod_url" pnpm exec prisma migrate deploy

# Les réparations ACL, catalogues scolaires et drapeaux plateforme sont des
# opérations métier manuelles. Une release ordinaire ne les rejoue jamais.
platform_admin_email=$(grep '^TEMPO_PLATFORM_ADMIN_EMAIL=' "$SHARED/env.prod" | cut -d= -f2-)
tempo_provision_initial_production

# ── 6. Bascule de release + services applicatifs ────────────────────────────
log "Activation de la release $TS"
previous_release=$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)
caddy_rollback_dir=""
caddy_changed=0

# Constat X2 : le retour arrière restaure les fichiers d'unité remplacés et ne
# redémarre que les unités déjà redémarrées sur la nouvelle release (un échec
# DEV ne redémarre plus PROD).
restarted_units=()
unit_backup_dir=$(mktemp -d)
restart_unit() {
    restarted_units+=("$1")
    systemctl --user restart "$1"
}
rollback_release() {
    trap - ERR INT TERM
    set +e
    if [ -n "$previous_release" ] && [ -d "$previous_release" ]; then
        ln -sfn "$previous_release" "$APP_ROOT/current"
    else
        # Premier déploiement : ne pas laisser pointer current vers un artefact
        # dont l'activation n'a pas été validée.
        [ ! -L "$APP_ROOT/current" ] || unlink "$APP_ROOT/current"
    fi
    for unit_name in tempo.service tempo-dev.service tempo-staging.service; do
        if [ -f "$unit_backup_dir/$unit_name" ]; then
            cp -a "$unit_backup_dir/$unit_name" "$UNIT_DIR/$unit_name"
        elif [ -f "$unit_backup_dir/.absent-$unit_name" ]; then
            rm -f -- "$UNIT_DIR/$unit_name"
        fi
    done
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    if [ "${#restarted_units[@]}" -gt 0 ]; then
        systemctl --user restart "${restarted_units[@]}" >/dev/null 2>&1 || true
    fi
    if [ "$caddy_changed" -eq 1 ] && [ -d "$caddy_rollback_dir" ]; then
        for caddy_name in apply-vhosts.sh tempo.estrasse.fr.Caddyfile staging.estrasse.fr.Caddyfile; do
            case "$caddy_name" in
                apply-vhosts.sh)
                    caddy_destination="$CADDY_SHARED/$caddy_name"
                    ;;
                *)
                    caddy_destination="$CADDY_SHARED/vhosts.d/$caddy_name"
                    ;;
            esac
            if [ -f "$caddy_rollback_dir/$caddy_name" ]; then
                cp -a "$caddy_rollback_dir/$caddy_name" "$caddy_destination"
            else
                rm -f -- "$caddy_destination"
            fi
        done
        systemctl --user start caddy-shared-apply.service >/dev/null 2>&1 || true
    fi
}

activation_failed() {
    local status=$?
    [ "$status" -ne 0 ] || status=1
    echo "Activation interrompue : restauration de la release précédente." >&2
    rollback_release
    exit "$status"
}

# ── Accès fermé à DEV et staging (décision D2, constat X7) ─────────────────
# Créé une fois, hors dépôt, mode 600 ; le mot de passe n'est jamais affiché.
nonprod_dir="$HOME/.config/tempo"
nonprod_env="$nonprod_dir/nonprod-auth.env"
if [ ! -f "$nonprod_env" ]; then
    mkdir -p "$nonprod_dir"
    chmod 700 "$nonprod_dir"
    nonprod_password=$(openssl rand -base64 32 | tr -d '/+=\n' | cut -c1-24)
    # Mot de passe par l'entrée standard, jamais dans la ligne de commande.
    nonprod_hash=$(printf '%s\n' "$nonprod_password" | /usr/bin/caddy hash-password)
    (
        umask 077
        printf 'TEMPO_NONPROD_USER=tempo-acces\nTEMPO_NONPROD_HASH=%s\n' "$nonprod_hash" >"$nonprod_env"
        printf '%s\n' "$nonprod_password" >"$nonprod_dir/nonprod-password"
    )
    unset nonprod_password nonprod_hash
    log "Accès DEV et staging : identifiant tempo-acces ; mot de passe dans $nonprod_dir/nonprod-password (mode 600)"
fi
# ── Autorité d'identité commune : le Basic Auth de DEV n'est retiré qu'après
# une transition réellement configurée ET vérifiée (constat R9, décision David
# oct. 2026). Retirer la popup sans autorité partagée opérationnelle exposerait la
# base DEV, dont les anciennes connexions locales doivent être retirées.
# La vérification est déportée dans un script distinct, exécutable et testable
# sans le VPS : preuve d'authentification technique réellement réussie auprès de
# l'autorité (pas un simple code HTTP toléré) et état COURANT du magasin DEV lu en
# lecture seule. Un reçu de préparation ne remplace pas ces contrôles.
# Le reçu en place est prioritaire ; un reçu présent mais invalide doit échouer,
# sans revenir silencieusement à une ancienne attestation d’anonymisation.
dev_identity_stamp="$HOME/.config/tempo/dev-identity-prepared.stamp"
if [ ! -e "$dev_identity_stamp" ] && [ ! -L "$dev_identity_stamp" ]; then
    dev_identity_stamp="$HOME/.config/tempo/dev-anonymized.stamp"
fi
dev_vhost_block=$(awk '/handle @tempoDev[[:space:]]*\{/,/^[[:space:]]*\}/' deploy/vps/tempo.estrasse.fr.Caddyfile)
if ! printf '%s\n' "$dev_vhost_block" | grep -q 'basic_auth'; then
    bash deploy/vps/check-identity-transition.sh \
        --env-prod "$SHARED/env.prod" --env-dev "$SHARED/env.dev" \
        --stamp "$dev_identity_stamp" \
        || { echo "Basic Auth de DEV retiré alors que la transition d'identité partagée n'est pas vérifiée. Rétablissez basic_auth ou terminez la configuration (voir docs/maintenance.md)." >&2; exit 1; }
    log "Basic Auth DEV retiré : autorité vérifiée par une authentification technique réussie et base DEV contrôlée en lecture seule."
fi
# STAGING reste protégé : la copie de PROD y est exposée sans autorité partagée.
staging_vhost_block=$(awk '/handle @tempoStaging[[:space:]]*\{/,/^[[:space:]]*\}/' deploy/vps/tempo.estrasse.fr.Caddyfile)
if [ -n "$staging_vhost_block" ] && ! printf '%s\n' "$staging_vhost_block" | grep -q 'basic_auth'; then
    echo "Le vhost de staging n'a plus de basic_auth : la copie de PROD serait publiquement accessible." >&2
    exit 1
fi
# Les routes internes de l'autorité ne doivent jamais être publiées par Caddy.
if ! grep -Eq '^[[:space:]]*path[[:space:]]+/api/internal' deploy/vps/tempo.estrasse.fr.Caddyfile; then
    echo "Le vhost ne bloque pas /api/internal/* : l'autorité d'identité serait joignable depuis Internet." >&2
    exit 1
fi

# Caddy est partagé : le vhost candidat est validé avant la bascule, rien n'est
# remplacé s'il est refusé.
bash deploy/vps/validate-vhost.sh deploy/vps/tempo.estrasse.fr.Caddyfile \
    || { echo "Vhost Tempo refusé par caddy adapt : rien n'est remplacé, la release active ne change pas." >&2; exit 1; }

# Toute erreur entre la bascule du symlink et la validation Caddy repasse les
# trois environnements sur la release précédente, y compris une erreur de cp,
# daemon-reload, enable ou restart.
trap activation_failed ERR INT TERM
ln -sfn "$RELEASE" "$APP_ROOT/current"
for unit_name in tempo.service tempo-dev.service tempo-staging.service; do
    if [ -f "$UNIT_DIR/$unit_name" ]; then
        cp -a "$UNIT_DIR/$unit_name" "$unit_backup_dir/$unit_name"
    else
        : >"$unit_backup_dir/.absent-$unit_name"
    fi
done
cp deploy/vps/tempo.service deploy/vps/tempo-dev.service deploy/vps/tempo-staging.service "$UNIT_DIR/"
if [ -f "$UNIT_DIR/tempo-demo.service" ]; then
    mv "$UNIT_DIR/tempo-demo.service" "$SHARED/retired/tempo-demo.service.$TS"
fi
systemctl --user daemon-reload
systemctl --user enable tempo.service tempo-dev.service tempo-staging.service

wait_for_health() {
    local unit=$1 port=$2 expected_environment=$3
    for _ in $(seq 1 30); do
        if curl -fsS -m 3 "http://127.0.0.1:${port}/api/health" \
            | grep -q "\"environment\":\"${expected_environment}\""; then
            echo "$expected_environment $port OK"
            return 0
        fi
        sleep 1
    done
    systemctl --user --no-pager status "$unit" || true
    journalctl --user -u "$unit" -n 80 --no-pager || true
    return 1
}

# DEV valide d'abord exactement le même artefact. Une panne DEV n'interrompt
# donc pas le processus PROD encore actif sur l'ancienne release.
restart_unit tempo-dev.service
if ! wait_for_health tempo-dev.service 3401 dev; then
    rollback_release
    echo "La nouvelle release ne répond pas correctement en DEV." >&2
    exit 1
fi

restart_unit tempo-staging.service
if ! wait_for_health tempo-staging.service 3402 staging; then
    rollback_release
    echo "La nouvelle release ne répond pas correctement en STAGING." >&2
    exit 1
fi

restart_unit tempo.service
if ! wait_for_health tempo.service 3400 prod; then
    rollback_release
    echo "La nouvelle release ne répond pas correctement en PROD." >&2
    exit 1
fi

# ── 7. Vhost Caddy partagé ──────────────────────────────────────────────────
log "Vhost Caddy partagé"
caddy_rollback_dir=$(mktemp -d "$SHARED/retired/caddy-before-$TS.XXXXXX")
[ ! -f "$CADDY_SHARED/apply-vhosts.sh" ] \
    || cp -a "$CADDY_SHARED/apply-vhosts.sh" "$caddy_rollback_dir/apply-vhosts.sh"
[ ! -f "$CADDY_SHARED/vhosts.d/tempo.estrasse.fr.Caddyfile" ] \
    || cp -a "$CADDY_SHARED/vhosts.d/tempo.estrasse.fr.Caddyfile" \
        "$caddy_rollback_dir/tempo.estrasse.fr.Caddyfile"
[ ! -f "$CADDY_SHARED/vhosts.d/staging.estrasse.fr.Caddyfile" ] \
    || cp -a "$CADDY_SHARED/vhosts.d/staging.estrasse.fr.Caddyfile" \
        "$caddy_rollback_dir/staging.estrasse.fr.Caddyfile"
caddy_changed=1
cp deploy/vps/apply-vhosts.sh "$CADDY_SHARED/apply-vhosts.sh"
chmod +x "$CADDY_SHARED/apply-vhosts.sh"
# Écriture atomique : le minuteur caddy-shared-apply peut concaténer
# vhosts.d à tout instant — un cp direct lui ferait lire un fichier
# tronqué et charger une config sans le bloc tempo (TLS cassé).
cp deploy/vps/tempo.estrasse.fr.Caddyfile "$CADDY_SHARED/vhosts.d/.tempo.estrasse.fr.Caddyfile.incoming"
mv -f "$CADDY_SHARED/vhosts.d/.tempo.estrasse.fr.Caddyfile.incoming" \
    "$CADDY_SHARED/vhosts.d/tempo.estrasse.fr.Caddyfile"
# La préproduction passe par le même domaine et le cookie de routage. Retirer
# un éventuel ancien vhost évite toute dépendance à un DNS ou certificat séparé.
rm -f -- "$CADDY_SHARED/vhosts.d/staging.estrasse.fr.Caddyfile"
if [ ! -e "$CADDY_SHARED/vhosts.d/s.estrasse.fr.Caddyfile" ] \
   && [ -f "$HOME/apps/vigie-sante/current/deploy/vps/s.estrasse.fr.Caddyfile" ]; then
    ln -s "$HOME/apps/vigie-sante/current/deploy/vps/s.estrasse.fr.Caddyfile" \
        "$CADDY_SHARED/vhosts.d/s.estrasse.fr.Caddyfile"
fi
cp deploy/vps/caddy-shared-apply.service deploy/vps/caddy-shared-apply.timer "$UNIT_DIR/"
systemctl --user daemon-reload
# L'applicateur partagé remplace celui de VIGIE (sinon ils s'écrasent mutuellement)
if systemctl --user is-enabled vigie-caddy-apply.timer >/dev/null 2>&1; then
    systemctl --user disable --now vigie-caddy-apply.timer
    echo "vigie-caddy-apply.timer désactivé (remplacé par caddy-shared-apply)"
fi
systemctl --user enable --now caddy-shared-apply.timer
systemctl --user start caddy-shared-apply.service
curl -fsS -m 10 https://tempo.estrasse.fr/api/health | grep -q '"environment":"prod"'

# Release, trois services et terminaison TLS sont maintenant validés.
trap - ERR INT TERM

# Constat X1 : les tâches planifiées suivent la release seulement maintenant ;
# un échec ici laisse leur checkout intact sur la release précédente.
if ! bash deploy/vps/sync-jobs-checkout.sh; then
    log "Attention : checkout des tâches non aligné ; lancer deploy/vps/sync-jobs-checkout.sh après vérification."
fi
rm -rf -- "$caddy_rollback_dir"
caddy_rollback_dir=""
caddy_changed=0

# Rotation après validation seulement : la release de secours doit encore
# exister tant que le rollback automatique est armé.
KEEP=5
current_target=$(readlink -f "$APP_ROOT/current")
ls -1t "$APP_ROOT/releases" | tail -n +$((KEEP + 1)) | while IFS= read -r old; do
    old_path="$APP_ROOT/releases/$old"
    case "$old_path" in
        "$APP_ROOT"/releases/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]) ;;
        *) echo "Rotation ignorée (nom de release inattendu) : $old" >&2; continue ;;
    esac
    [ -d "$old_path" ] && [ ! -L "$old_path" ] || continue
    [ "$(readlink -f "$old_path")" = "$current_target" ] && continue
    [ -n "$previous_release" ] && [ "$(readlink -f "$old_path")" = "$previous_release" ] && continue
    rm -rf -- "$old_path"
    echo "release purgée : $old"
done

# ── 8. Sauvegarde des bases toutes les six heures ─────────────────────────────────────
log "Sauvegarde toutes les six heures et restauration testée chaque semaine"
chmod +x deploy/vps/backup.sh deploy/vps/restore-test.sh deploy/vps/restore-uploads.sh deploy/vps/refresh-dev-from-prod.sh
chmod +x deploy/vps/backup-offsite.sh
# Disponible sur la machine, mais activé seulement après configuration et essai.
cp deploy/vps/tempo-backup-offsite.service deploy/vps/tempo-backup-offsite.timer "$UNIT_DIR/"
cp deploy/vps/tempo-backup.service deploy/vps/tempo-backup.timer \
   deploy/vps/tempo-restore-test.service deploy/vps/tempo-restore-test.timer "$UNIT_DIR/"
systemctl --user daemon-reload

# Planifications désactivées par défaut : activation explicite dans /admin/taches.

# ── 9. Tâches planifiées métier (clôture annuelle + offboarding nocturne) ────
log "Tâches planifiées métier"
chmod +x deploy/vps/closeout.sh deploy/vps/offboarding-sweep.sh
chmod +x deploy/vps/reminders.sh deploy/vps/attendance-reminders.sh
chmod +x deploy/vps/accrual.sh
chmod +x deploy/vps/projection.sh
# Constat X4 : chaque tâche planifiée prévient en cas d'échec (OnFailure).
chmod +x deploy/vps/job-alert.sh
cp deploy/vps/tempo-alert@.service "$UNIT_DIR/"
cp deploy/vps/tempo-closeout.service deploy/vps/tempo-closeout.timer "$UNIT_DIR/"
cp deploy/vps/tempo-offboarding-sweep.service deploy/vps/tempo-offboarding-sweep.timer "$UNIT_DIR/"
cp deploy/vps/tempo-reminders.service deploy/vps/tempo-reminders.timer "$UNIT_DIR/"
cp deploy/vps/tempo-attendance-reminders.service deploy/vps/tempo-attendance-reminders.timer "$UNIT_DIR/"
chmod +x deploy/vps/shift-swap-expiry.sh
cp deploy/vps/tempo-shift-swap-expiry.service deploy/vps/tempo-shift-swap-expiry.timer "$UNIT_DIR/"
cp deploy/vps/tempo-accrual.service deploy/vps/tempo-accrual.timer "$UNIT_DIR/"
# Programmes de recharge : minuteur INSTALLÉ mais volontairement NON activé
# (décision chantier). Il ne s'active que sur demande explicite de l'exploitant.
chmod +x deploy/vps/recharge.sh
cp deploy/vps/tempo-recharge.service deploy/vps/tempo-recharge.timer "$UNIT_DIR/"
cp deploy/vps/tempo-projection.service deploy/vps/tempo-projection.timer "$UNIT_DIR/"
chmod +x deploy/vps/email-outbox.sh
cp deploy/vps/tempo-email-outbox.service deploy/vps/tempo-email-outbox.timer "$UNIT_DIR/"
systemctl --user daemon-reload
cp deploy/vps/tempo-retention.service deploy/vps/tempo-retention.timer "$UNIT_DIR/"
systemctl --user daemon-reload
tempo_enable_initial_business_jobs tempo-retention.timer tempo-closeout.timer \
    tempo-offboarding-sweep.timer tempo-reminders.timer tempo-accrual.timer \
    tempo-projection.timer tempo-email-outbox.timer tempo-attendance-reminders.timer

# Contrôles techniques installés, désactivés par défaut.
chmod +x deploy/vps/dependency-audit.sh deploy/vps/rotate-logs.sh
cp deploy/vps/tempo-dependency-audit.service deploy/vps/tempo-dependency-audit.timer "$UNIT_DIR/"
cp deploy/vps/tempo-logrotate.service deploy/vps/tempo-logrotate.timer "$UNIT_DIR/"
systemctl --user daemon-reload

# Aucune activation technique implicite.
# Recalcule les échéances des minuteurs déjà actifs après changement de cadence.
for timer in tempo-backup.timer tempo-offboarding-sweep.timer; do
    if systemctl --user is-active --quiet "$timer"; then systemctl --user restart "$timer"; fi
done

# L'arrêt volontaire est un état normal : l'écran affiche l'état systemd réel.
log "Tâches automatiques : activation et état dans Administration → Tâches automatiques."

log "Terminé. Vérifier : https://tempo.estrasse.fr (prod/dev/préproduction)"
