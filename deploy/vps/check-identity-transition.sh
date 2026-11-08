#!/usr/bin/env bash
#
# Garde de la transition d'identité partagée PROD/DEV — LECTURE SEULE.
#
# Décide si le Basic Auth de DEV peut être retiré. Un horodatage d'anonymisation
# ne suffit pas : ce qui compte est l'ÉTAT COURANT du magasin DEV et une preuve
# d'authentification technique réellement réussie auprès de l'autorité.
#
# Usage :
#   check-identity-transition.sh --env-prod FICHIER --env-dev FICHIER \
#       --stamp FICHIER [--probe-id IDENTIFIANT]
#
# Sortie 0 = retrait autorisé. Sortie 1 + diagnostic sur stderr = refus.
# Ne journalise AUCUN secret : ni jeton, ni empreinte, ni mot de passe, et
# jamais une valeur lue dans un fichier de configuration.
#
# Deux contraintes techniques ont été imposées après revue :
#   - `curl` écrit le CORPS avant `--write-out` : le corps est donc demandé dans
#     un fichier privé (`--output`) et le statut seul est lu sur la sortie
#     standard. Une erreur de transport est refusée même si un statut apparaît.
#   - `psql` ne reçoit AUCUNE information de connexion en argument : `argv` peut être lu par un autre processus local.
#     Les paramètres viennent de l'environnement libpq et le mot de passe passe
#     dans un fichier `PGPASSFILE` privé. `-X` ignore tout psqlrc, `-w` interdit
#     toute question interactive, et la transaction est imposée LECTURE SEULE.
#
# Les binaires `curl`, `psql` et `node` sont pris dans le PATH : les tests les
# simulent sans réseau, sans base servie et sans VPS.
set -euo pipefail
umask 077

env_prod='' env_dev='' stamp='' probe_id='transition-probe-inexistant'

while [ $# -gt 0 ]; do
    case "$1" in
        --env-prod) env_prod=${2:-}; shift 2 ;;
        --env-dev) env_dev=${2:-}; shift 2 ;;
        --stamp) stamp=${2:-}; shift 2 ;;
        --probe-id) probe_id=${2:-}; shift 2 ;;
        *) echo "Argument inconnu : $1" >&2; exit 2 ;;
    esac
done

fail() { echo "Transition d'identité refusée : $1" >&2; exit 1; }

env_value() { # env_value FICHIER CLE → valeur, vide si absente
    grep "^$2=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- || true
}

trim() { printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }

[ -n "$env_prod" ] && [ -n "$env_dev" ] && [ -n "$stamp" ] \
    || fail 'chemins des fichiers de configuration non fournis'
[ -f "$env_prod" ] || fail 'fichier de configuration de production absent'
[ -f "$env_dev" ] || fail 'fichier de configuration de développement absent'
[ -f "$stamp" ] || fail 'aucune trace de préparation de la copie DEV'
case "$probe_id" in
    *[!A-Za-z0-9._-]* | '') fail 'identifiant de sonde invalide (caractères alphanumériques, point, tiret, tiret bas)' ;;
esac
[ "${#probe_id}" -le 64 ] || fail 'identifiant de sonde trop long'

# ── 1. Rôles déclarés des deux processus ──────────────────────────────────────
[ "$(env_value "$env_prod" TEMPO_IDENTITY_AUTHORITY)" = 'shared' ] || fail 'production non déclarée en mode partagé'
[ "$(env_value "$env_dev" TEMPO_IDENTITY_AUTHORITY)" = 'shared' ] || fail 'développement non déclaré en mode partagé'
[ "$(env_value "$env_prod" TEMPO_IDENTITY_AUTHORITY_HOST)" = '1' ] || fail 'production non déclarée comme hôte du magasin'

# Le runtime de DEV doit être reconnu comme développement : c'est la seule
# condition qui autorise l'exception du compte admin local.
[ "$(env_value "$env_dev" TEMPO_ENV)" = 'dev' ] || fail 'le développement doit déclarer TEMPO_ENV=dev'

# Un DEV déclaré hôte choisirait hostAuthority : il pourrait alors rattacher un
# compte local à partir de son ANCIEN mot de passe (migration juste-à-temps).
# Normalisation identique à isIdentityHost() pour ne jamais contredire le runtime.
dev_host=$(trim "$(env_value "$env_dev" TEMPO_IDENTITY_AUTHORITY_HOST)" | tr '[:upper:]' '[:lower:]')
case "$dev_host" in
    1 | true | yes | on) fail 'le développement doit être client, jamais hôte du magasin' ;;
esac

read_prod=$(trim "$(env_value "$env_prod" TEMPO_IDENTITY_AUTHORITY_TOKEN)")
read_dev=$(trim "$(env_value "$env_dev" TEMPO_IDENTITY_AUTHORITY_TOKEN)")
host_prod=$(trim "$(env_value "$env_prod" TEMPO_IDENTITY_HOST_TOKEN)")
host_dev=$(trim "$(env_value "$env_dev" TEMPO_IDENTITY_HOST_TOKEN)")

[ -n "$read_prod" ] || fail 'jeton de lecture absent de la production'
[ -n "$host_prod" ] || fail 'jeton d’écriture absent de la production'
[ -n "$read_dev" ] || fail 'jeton de lecture absent du développement'
[ "$read_dev" = "$read_prod" ] || fail 'jeton de lecture différent entre DEV et PROD'
[ "$read_dev" != "$host_prod" ] || fail 'jeton de lecture identique au jeton d’écriture'
[ -z "$host_dev" ] || fail 'le développement détient un jeton d’écriture sur le magasin commun'

# Le jeton est interpolé dans la configuration curl, jamais interprété comme
# une directive : seuls les caractères usuels des jetons Bearer sont acceptés.
case "$read_dev" in
    *[!A-Za-z0-9._~+/=-]*) fail 'format du jeton de lecture invalide' ;;
esac

# ── 2. URL de l'autorité : boucle locale, port PROD existant, chemin attendu ─
url=$(env_value "$env_dev" TEMPO_IDENTITY_AUTHORITY_URL)
[ "$url" = 'http://127.0.0.1:3400' ] \
    || fail 'URL de l’autorité autre que http://127.0.0.1:3400 (port applicatif existant, aucun nouveau port)'

# ── 3. Preuve d'authentification technique AUPRÈS de l'autorité ──────────────
# `get-status` sur un identifiant de sonde inexistant doit répondre 404 AVEC le
# corps attendu : la requête a passé le contrôle de jeton et atteint le
# manipulateur. Un 401/403 signifie précisément que le jeton runtime est refusé ;
# un 400 ou un 429 que le service n'est pas exploitable.
# Le jeton vit dans un fichier de configuration privé (600) : jamais dans argv.
probe_dir=$(mktemp -d) || fail 'création du répertoire de sonde impossible'
chmod 700 "$probe_dir"
probe_config="$probe_dir/curl.conf"
probe_body="$probe_dir/body.json"
pgpass_file="$probe_dir/pgpass"
cleanup() { rm -rf "$probe_dir"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
: > "$probe_body"

printf '%s\n' \
    "url = \"$url/api/internal/identity/identities/get-status\"" \
    'request = "POST"' \
    'header = "content-type: application/json"' \
    "header = \"authorization: Bearer $read_dev\"" \
    "data = \"{\\\"subjectId\\\":\\\"$probe_id\\\"}\"" \
    'silent' \
    'max-time = 5' \
    'write-out = "%{http_code}"' > "$probe_config"
chmod 600 "$probe_config"

# Le corps part dans un fichier, le statut seul revient sur la sortie standard :
# l'ordre réel de curl (corps d'abord) ne peut donc plus corrompre la lecture.
if ! code=$(curl -q --noproxy '*' --config "$probe_config" --output "$probe_body" 2>/dev/null); then
    fail 'sonde d’autorité : erreur de transport, aucune réponse exploitable'
fi
code=$(trim "$code")
case "$code" in
    '' | *[!0-9]*) fail 'sonde d’autorité : aucun statut HTTP renvoyé' ;;
esac
[ "${#code}" -eq 3 ] || fail 'sonde d’autorité : statut HTTP inattendu'

case "$code" in
    404) ;;
    400) fail 'sonde d’autorité : requête rejetée (400), service non exploitable' ;;
    401) fail 'sonde d’autorité : jeton de lecture refusé (401)' ;;
    403) fail 'sonde d’autorité : jeton de lecture non autorisé (403) — le runtime n’accepte pas le jeton configuré' ;;
    429) fail 'sonde d’autorité : débit dépassé (429), autorité non exploitable pour la vérification' ;;
    *) fail 'sonde d’autorité : aucune réponse exploitable' ;;
esac

# Le corps est relu DEPUIS LE FICHIER et parsé comme JSON : un 404 de Caddy ou
# d'un autre service, dont le corps n'est pas notre objet, ne suffit pas.
node -e 'const fs=require("node:fs");let t;try{t=fs.readFileSync(process.argv[1],"utf8");}catch{process.exit(1);}let j;try{j=JSON.parse(t);}catch{process.exit(1);}process.exit(j&&typeof j==="object"&&!Array.isArray(j)&&Object.keys(j).length===1&&j.error==="unknown_subject"?0:1);' "$probe_body" \
    || fail 'sonde d’autorité : réponse 404 sans corps attendu, ce n’est pas l’endpoint interne de l’autorité'

# ── 4. État COURANT du magasin DEV (lecture seule, sans secret en argv) ───────
database_url=$(env_value "$env_dev" DATABASE_URL)
[ -n "$database_url" ] || fail 'URL de base de développement absente de la configuration'

# Décomposition explicite de l'URL Prisma. Pas de chaîne de connexion libpq
# transmise comme PGDATABASE (son interprétation varie entre clients). Aucun
# paramètre n'est ignoré : une option ou un schéma non pris en charge fait échouer
# la garde plutôt que de vérifier une autre cible que celle utilisée par DEV.
if ! TEMPO_DB_URL="$database_url" node - "$probe_dir" <<'NODE' 2>/dev/null
const fs = require('node:fs');
const path = require('node:path');
try {
    const u = new URL(process.env.TEMPO_DB_URL);
    if (!['postgres:', 'postgresql:'].includes(u.protocol) || u.hash) throw 0;
    const host = u.hostname;
    const port = u.port || '5432';
    const user = decodeURIComponent(u.username);
    const password = decodeURIComponent(u.password);
    const database = decodeURIComponent(u.pathname.slice(1));
    if (!/^[A-Za-z0-9._-]+$/.test(host) || Number(port) < 1 || Number(port) > 65535) throw 0;
    if (!user || !password || !database || database.includes('/')) throw 0;
    if ([user, password, database].some(value => /[\0\r\n]/.test(value))) throw 0;
    const options = [...u.searchParams];
    if (options.some(([key]) => !['schema', 'sslmode', 'connection_limit', 'pool_timeout', 'connect_timeout'].includes(key))) throw 0;
    if (new Set(options.map(([key]) => key)).size !== options.length) throw 0;
    if (u.searchParams.has('schema') && u.searchParams.get('schema') !== 'public') throw 0;
    for (const key of ['connection_limit', 'pool_timeout', 'connect_timeout']) {
        if (u.searchParams.has(key) && !/^\d+$/.test(u.searchParams.get(key))) throw 0;
    }
    const sslmode = u.searchParams.get('sslmode') || 'prefer';
    if (!['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'].includes(sslmode)) throw 0;
    const dir = process.argv[2];
    for (const [name, value] of Object.entries({ host, port, user, database, sslmode })) {
        fs.writeFileSync(path.join(dir, name), value, { mode: 0o600 });
    }
    const escape = value => value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
    fs.writeFileSync(path.join(dir, 'pgpass'), [host, port, database, user, password].map(escape).join(':') + '\n', { mode: 0o600 });
} catch { process.exit(1); }
NODE
then
    fail 'URL PostgreSQL de développement invalide ou paramètres non pris en charge'
fi
pg_host=$(cat "$probe_dir/host")
pg_port=$(cat "$probe_dir/port")
pg_user=$(cat "$probe_dir/user")
pg_db=$(cat "$probe_dir/database")
pg_sslmode=$(cat "$probe_dir/sslmode")

# Identifiant et organisation attendus du compte admin local : ce sont ceux que le
# runtime utilisera pour le reconnaître (auth.ts compare l'adresse au login
# normalisé et exige isSuperAdmin), pas une approximation.
admin_login=$(trim "$(env_value "$env_dev" TEMPO_DEV_ADMIN_LOGIN)" | tr '[:upper:]' '[:lower:]')
if [ -z "$admin_login" ]; then
    grep -q '^TEMPO_DEV_ADMIN_LOGIN=' "$env_dev" && fail 'identifiant du compte admin local vide'
    admin_login='admin'
fi
[ "${#admin_login}" -ge 2 ] || fail 'identifiant du compte admin local trop court'
[ "${#admin_login}" -le 64 ] || fail 'identifiant du compte admin local trop long'
case "$admin_login" in
    *@*) fail 'identifiant du compte admin local invalide (il ne doit pas contenir d’arobase)' ;;
esac
admin_org=$(trim "$(env_value "$env_dev" TEMPO_DEV_ADMIN_ORG)")
[ -n "$admin_org" ] || fail 'organisation du compte admin local non configurée (TEMPO_DEV_ADMIN_ORG)'

# Deux procédures ont des effets distincts : le refresh produit une attestation
# d'anonymisation ; la migration en place produit un reçu de préparation identité
# sans prétendre anonymiser ou remplacer les données métier. Aucun de ces reçus
# ne dispense des contrôles SQL globaux exécutés ensuite.
if ! receipt_org=$(node - "$stamp" "$pg_host" "$pg_port" "$pg_db" <<'NODE' 2>/dev/null
const fs = require('node:fs');
try {
    const [file, host, port, database] = process.argv.slice(2);
    const source = fs.readFileSync(file, 'utf8');
    if (source.length > 8192 || source.includes('\r')) throw 0;
    const rows = source.split('\n');
    if (rows.at(-1) === '') rows.pop();
    const pairs = rows.map(line => {
        const separator = line.indexOf('=');
        if (separator < 1) throw 0;
        return [line.slice(0, separator), line.slice(separator + 1)];
    });
    const data = Object.fromEntries(pairs);
    if (Object.keys(data).length !== pairs.length) throw 0;
    if (data.database !== database || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(data.at)) throw 0;
    if (!Number.isFinite(Date.parse(data.at)) || new Date(data.at).toISOString().replace('.000Z', 'Z') !== data.at.replace('.000Z', 'Z')) throw 0;
    if (['identity-preserving-data-v1', 'identity-independent-credentials-v1'].includes(data.preparation)) {
        const keys = ['preparation', 'completed', 'database', 'host', 'port', 'organization', 'digest', 'at'];
        if (keys.length !== pairs.length || pairs.some(([key]) => !keys.includes(key))) throw 0;
        if (data.completed !== '1' || data.host !== host || data.port !== port) throw 0;
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(data.organization) || !/^[a-f0-9]{64}$/.test(data.digest)) throw 0;
        if ((fs.statSync(file).mode & 0o777) !== 0o600) throw 0;
        process.stdout.write(data.organization);
    } else {
        const keys = ['database', 'at', 'anonymized'];
        if (keys.length !== pairs.length || pairs.some(([key]) => !keys.includes(key)) || data.anonymized !== '1') throw 0;
    }
} catch { process.exit(1); }
NODE
); then
    fail 'attestation d’anonymisation ou reçu de préparation identité invalide, incomplet ou ne correspondant pas à la base configurée'
fi

# Environnement libpq uniquement : aucune valeur sensible en argv. Les variables
# héritées qui détourneraient la connexion sont retirées du processus.
for variable in ${!PG*}; do unset "$variable"; done
export PGHOST="$pg_host" PGPORT="$pg_port" PGUSER="$pg_user" PGDATABASE="$pg_db"
export PGPASSFILE="$pgpass_file" PGCONNECT_TIMEOUT=5 PGSSLMODE="$pg_sslmode"
export PGOPTIONS='-c default_transaction_read_only=on -c search_path=public -c statement_timeout=5000 -c lock_timeout=5000'

dev_sql() {
    printf '%s\n' 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' "$1;" 'COMMIT;' \
        | psql -X -w -qAt -v ON_ERROR_STOP=1 \
            -v admin_login="$admin_login" -v admin_org="$admin_org" -v prepared_org="$receipt_org" 2>/dev/null \
        || printf 'ERREUR\n'
}

# Une seule transaction fournit une vue cohérente des quatre conditions. Les
# tables sont qualifiées : search_path et les paramètres hérités ne peuvent pas
# détourner la vérification vers un autre magasin.
state=$(dev_sql 'SELECT
    (SELECT count(*) FROM public."IdentitySubject"),
    (SELECT count(*) FROM public."User" WHERE "identitySource" IS DISTINCT FROM '"'"'dev-local'"'"' AND "passwordHash" IS NOT NULL),
    (SELECT count(*) FROM public."User" WHERE "identitySource" = '"'"'dev-local'"'"' AND "deletedAt" IS NULL),
    (SELECT count(*) FROM public."User" AS u JOIN public."Organization" AS o ON o.id = u."organizationId"
      WHERE u."identitySource" = '"'"'dev-local'"'"' AND u."status" = '"'"'ACTIVE'"'"'
        AND u."isSuperAdmin" = true AND u."identitySubjectId" IS NULL
        AND u."passwordHash" IS NOT NULL AND u."passwordHash" <> '"'"''"'"'
        AND u."deletedAt" IS NULL AND u."email" = :'"'"'admin_login'"'"'
        AND (o."id" = :'"'"'admin_org'"'"' OR o."slug" = :'"'"'admin_org'"'"')
        AND (:'"'"'prepared_org'"'"' = '"'"''"'"' OR u."organizationId" = :'"'"'prepared_org'"'"'))')
[[ "$state" =~ ^[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+$ ]] || fail 'vérification du magasin DEV impossible'
IFS='|' read -r subjects ordinary_hashes admin_rows eligible_admins <<< "$state"
[ "$subjects" = '0' ] || fail 'le magasin d’identités de la copie DEV n’est pas vide'
# Toutes les empreintes ordinaires sont interdites, même uniques, salées
# différemment, sur un compte désactivé ou supprimé. Pas de comparaison bcrypt.
[ "$ordinary_hashes" = '0' ] || fail 'des comptes de la copie DEV portent encore une empreinte locale'
[ "$admin_rows" = '1' ] || fail 'compte admin local dédié absent ou multiple'
[ "$eligible_admins" = '1' ] || fail 'compte admin local non éligible : identifiant, organisation, statut ou super-administration ne correspondent pas à la configuration'

exit 0
