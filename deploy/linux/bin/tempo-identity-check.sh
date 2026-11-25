#!/usr/bin/env bash
# Preuve d'authentification DEV auprès de l'autorité de PROD — LECTURE SEULE.
#
# Équivalent local de deploy/vps/check-identity-transition.sh.
#
# DEUX PHASES DISTINCTES, parce qu'elles ne s'exécutent pas au même moment de
# l'installation et qu'aucune ne doit être abandonnée pour faire avancer l'autre :
#
#   --phase pre   preuve PRÉALABLE À PUBLICATION (le proxy n'existe pas encore) :
#                 1. les rôles déclarés des deux processus ;
#                 2. une sonde d'authentification aboutie AUPRÈS de l'autorité :
#                    le jeton de lecture est accepté et le manipulateur interne
#                    répond son objet attendu ;
#                 3. l'état courant du magasin : l'hôte porte des sujets, le
#                    magasin DEV reste le sien, et le compte admin local de
#                    développement est présent et éligible.
#                 C'est cette preuve qui autorise la publication du vhost.
#
#   --phase post  assertion APRÈS DÉMARRAGE DU PROXY :
#                 4. la route interne n'est pas joignable PAR LE PROXY PUBLIC.
#                 Inexécutable avant que le proxy tourne ; elle ne doit donc pas
#                 être mélangée à la preuve préalable, sans quoi une première
#                 installation ne peut jamais aboutir.
#
#   --phase all   les deux, dans cet ordre (usage de l'exploitant, et contrôle
#                 final après publication).
#
# Aucune phase ne désarme une garde : « pre » ne publie rien, « post » exige que
# le proxy tourne réellement.
#
# Aucun secret en argument : le jeton vit dans un fichier de configuration curl
# privé et les paramètres libpq dans un PGPASSFILE privé.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"

PHASE="all"
while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --probe-id) PROBE_ID="${2:?}"; shift ;;
    --phase) PHASE="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" ]] || die "--state-dir requis."
case "$PHASE" in pre|post|all) ;; *) die "--phase vaut pre, post ou all (reçu : ${PHASE})." ;; esac
state_load
state_export
PROBE_ID="${PROBE_ID:-transition-probe-inexistant}"
case "$PROBE_ID" in
  *[!A-Za-z0-9._-]*|'') die "identifiant de sonde invalide" ;;
esac
(( ${#PROBE_ID} <= 64 )) || die "identifiant de sonde trop long"

SECRETS_DIR="${TEMPO_STATE_DIR}/secrets"
read_key() { sed -n "s/^$2=//p" "$1" | tail -n1 | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }

# Les deux phases partagent le même répertoire de travail privé et le même
# nettoyage : les copies déposées dans un conteneur doivent disparaître même si
# la sonde échoue.
probe_dir="$(mktemp -d "${TEMPO_STATE_DIR}/.probe.XXXXXX")"
chmod 700 "$probe_dir"
COPIED_IN_CONTAINER=()
cleanup_probe() {
  local entry service path
  for entry in "${COPIED_IN_CONTAINER[@]:-}"; do
    [[ -n "$entry" ]] || continue
    service="${entry%%::*}"
    path="${entry#*::}"
    remove_from_container "$service" "$path"
  done
  rm -rf -- "$probe_dir"
}
trap cleanup_probe EXIT
trap 'cleanup_probe; exit 130' INT
trap 'cleanup_probe; exit 143' TERM

# Jeton de lecture : lu une fois, utilisé par les deux phases, et jamais placé
# dans une ligne de commande.
read_dev="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_TOKEN)"

# ── Phase « pre » : preuve préalable à publication ────────────────────────────
prove_before_publication() {
  # 1. Rôles déclarés
  [[ "$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY)" == "shared" ]] || die "production non déclarée en mode partagé"
  [[ "$(read_key "${SECRETS_DIR}/env.dev"  TEMPO_IDENTITY_AUTHORITY)" == "shared" ]] || die "développement non déclaré en mode partagé"
  [[ "$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY_HOST)" == "1" ]] || die "production non déclarée comme hôte du magasin"
  [[ "$(read_key "${SECRETS_DIR}/env.dev"  TEMPO_ENV)" == "dev" ]] || die "le développement doit déclarer TEMPO_ENV=dev"
  case "$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_HOST | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) die "le développement doit être client, jamais hôte du magasin" ;;
  esac

  local read_prod host_prod host_dev
  read_prod="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY_TOKEN)"
  host_prod="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_HOST_TOKEN)"
  host_dev="$(read_key "${SECRETS_DIR}/env.dev"   TEMPO_IDENTITY_HOST_TOKEN)"
  [[ -n "$read_prod" ]]  || die "jeton de lecture absent de la production"
  [[ -n "$host_prod" ]]  || die "jeton d'écriture absent de la production"
  [[ -n "$read_dev" ]]   || die "jeton de lecture absent du développement"
  [[ "$read_dev" == "$read_prod" ]] || die "jeton de lecture différent entre DEV et PROD"
  [[ "$read_dev" != "$host_prod" ]] || die "jeton de lecture identique au jeton d'écriture"
  [[ -z "$host_dev" ]]   || die "le développement détient un jeton d'écriture sur le magasin commun"
  case "$read_dev" in *[!A-Za-z0-9._~+/=-]*) die "format du jeton de lecture invalide" ;; esac

  # Valeur attendue : la BASE du client d'autorité, préfixe des routes internes
  # inclus (src/server/identity/authority.ts :: rawPost y ajoute « /authenticate »
  # et « /identities/get-status »). Exiger l'origine seule laisserait le vrai
  # client hors route pendant qu'une sonde manuelle, elle, passerait.
  local authority_base="$(state_get authorityUrl)"
  url="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_URL)"
  [[ "$url" == "$authority_base" ]] \
    || die "URL de l'autorité autre que « ${authority_base} » (préfixe /api/internal/identity inclus)"

  # 2. Sonde d'authentification réelle auprès de l'autorité. Le corps est demandé
  # dans un fichier : curl écrit le corps avant « --write-out », le statut seul
  # revient sur la sortie standard.
  # La route est ajoutée À LA BASE, sans jamais doubler le préfixe : la base se
  # termine déjà par /api/internal/identity.
  printf 'url = "%s/identities/get-status"\nrequest = "POST"\nheader = "content-type: application/json"\nheader = "authorization: Bearer %s"\ndata = "{\\"subjectId\\":\\"%s\\"}"\nsilent\nshow-error\nmax-time = 5\nwrite-out = "%%{http_code}"\n' \
    "$url" "$read_dev" "$PROBE_ID" >"${probe_dir}/curl.conf"
  chmod 600 "${probe_dir}/curl.conf"
  : >"${probe_dir}/body.json"
  chmod 600 "${probe_dir}/body.json"

  # Le fichier de configuration appartient à l'utilisateur du conteneur (UID 1001) :
  # « compose cp » le laisserait appartenir à root, en 0600, donc illisible par curl.
  copy_into_container "${probe_dir}/curl.conf" tempo-dev /tmp/tempo-probe.conf
  copy_into_container "${probe_dir}/body.json" tempo-dev /tmp/tempo-probe-body.json
  COPIED_IN_CONTAINER+=("tempo-dev::/tmp/tempo-probe.conf" "tempo-dev::/tmp/tempo-probe-body.json")

  local code
  if ! code="$(compose exec -T tempo-dev curl --config /tmp/tempo-probe.conf --output /tmp/tempo-probe-body.json 2>/dev/null)"; then
    die "sonde d'autorité : erreur de transport, aucune réponse exploitable"
  fi
  code="$(printf '%s' "$code" | tr -d '[:space:]')"
  case "$code" in ''|*[!0-9]*) die "sonde d'autorité : aucun statut HTTP renvoyé" ;; esac
  [[ ${#code} -eq 3 ]] || die "sonde d'autorité : statut HTTP inattendu"
  compose cp "tempo-dev:/tmp/tempo-probe-body.json" "${probe_dir}/body.json" >/dev/null 2>&1 || true
  remove_from_container tempo-dev /tmp/tempo-probe.conf /tmp/tempo-probe-body.json

  case "$code" in
    404) ;;
    400) die "sonde d'autorité : requête rejetée (400), service non exploitable" ;;
    401) die "sonde d'autorité : jeton de lecture refusé (401)" ;;
    403) die "sonde d'autorité : jeton de lecture non autorisé (403)" ;;
    429) die "sonde d'autorité : débit dépassé (429), autorité non exploitable" ;;
    503) die "sonde d'autorité : autorité indisponible ou mal configurée (503)" ;;
    *)   die "sonde d'autorité : aucune réponse exploitable (${code})" ;;
  esac

  # Un 404 de Caddy ou d'un autre service ne suffit pas : le corps doit être notre
  # objet, lu DEPUIS LE FICHIER et parsé comme JSON.
  node -e '
const fs = require("node:fs");
let t; try { t = fs.readFileSync(process.argv[1], "utf8"); } catch { process.exit(1); }
let j; try { j = JSON.parse(t); } catch { process.exit(1); }
const ok = j && typeof j === "object" && !Array.isArray(j)
  && Object.keys(j).length === 1 && j.error === "unknown_subject";
process.exit(ok ? 0 : 1);
' "${probe_dir}/body.json" \
    || die "sonde d'autorité : réponse 404 sans corps attendu — ce n'est pas l'endpoint interne de l'autorité"

  # 3. État courant des magasins (lecture seule, aucun secret en argv).
  # L'entrée pgpass porte le MÊME hôte que PGHOST : sinon libpq ne trouve jamais
  # le mot de passe et la sonde échoue pour une raison sans rapport avec le sujet
  # vérifié.
  prod_subjects="$(pg_readonly "$(instance_db prod)" 'SELECT count(*) FROM public."IdentitySubject"')"
  [[ "$prod_subjects" =~ ^[0-9]+$ ]] || die "lecture du magasin PROD impossible"
  if (( prod_subjects < 1 )); then
    # Seule exception, et elle se PROUVE : l'instance a été installée pour créer
    # son premier compte dans le navigateur, la porte de l'assistant est toujours
    # ouverte et la base de PROD ne contient aucun compte. Tout autre magasin vide
    # reste une bascule non effectuée.
    local prod_users pending_setup
    [[ "$TEMPO_ADMIN_SETUP" == first-run ]] \
      || die "aucun sujet d'identité préparé sur l'hôte : la bascule partagée n'a pas été effectuée"
    prod_users="$(pg_readonly "$(instance_db prod)" 'SELECT count(*) FROM public."User"')"
    pending_setup="$(pg_readonly "$(instance_db prod)" 'SELECT count(*) FROM public."FirstRunSetup" WHERE "completedAt" IS NULL')"
    [[ "$prod_users" == 0 && "$pending_setup" == 1 ]] \
      || die "aucun sujet d'identité préparé sur l'hôte alors que la première installation n'est plus en attente : connectez-vous une fois avec le compte administrateur, ou relancez la préparation du magasin"
    warn "Première installation en attente : PROD n'a encore aucun compte, son magasin d'identités se remplira à la création du premier."
  fi

  local dev_admins dev_eligible
  dev_admins="$(pg_readonly "$(instance_db dev)" 'SELECT count(*) FROM public."User" WHERE "identitySource" = '"'"'dev-local'"'"' AND "deletedAt" IS NULL')"
  [[ "$dev_admins" =~ ^[0-9]+$ ]] || die "lecture du magasin DEV impossible"
  (( dev_admins == 1 )) || die "compte admin local de développement absent ou multiple dans DEV"

  dev_eligible="$(pg_readonly "$(instance_db dev)" 'SELECT count(*) FROM public."User" WHERE "identitySource" = '"'"'dev-local'"'"' AND "status" = '"'"'ACTIVE'"'"' AND "isSuperAdmin" = true AND "identitySubjectId" IS NULL AND "passwordHash" IS NOT NULL AND "passwordHash" <> '"'"''"'"' AND "deletedAt" IS NULL')"
  (( dev_eligible == 1 )) || die "compte admin local non éligible : statut, super-administration ou empreinte manquante"

  ok "Autorité d'identité : PROD hôte (${prod_subjects} sujet), DEV client authentifié, admin local éligible"
}

pg_readonly() { # pg_readonly BASE SQL
  local db="$1" sql="$2" password
  password="$(secret_value "${SECRETS_DIR}/env.secrets" OPERATOR_PASSWORD)"
  printf '127.0.0.1:5432:%s:tempo_operator:%s\n' "$db" "$password" >"${probe_dir}/pgpass.${db}"
  chmod 600 "${probe_dir}/pgpass.${db}"
  # Écrit par l'utilisateur du conteneur (UID 999) : « compose cp » laisserait un
  # fichier appartenant à root, en 0600, donc illisible par psql.
  copy_into_container "${probe_dir}/pgpass.${db}" postgres "/tmp/pgpass.${db}"
  COPIED_IN_CONTAINER+=("postgres::/tmp/pgpass.${db}")
  compose exec -T -e PGHOST=127.0.0.1 -e PGPORT=5432 -e PGUSER=tempo_operator \
    -e PGDATABASE="$db" -e PGPASSFILE=/tmp/pgpass."$db" \
    -e PGOPTIONS='-c default_transaction_read_only=on -c search_path=public -c statement_timeout=5000 -c lock_timeout=5000' \
    postgres psql -X -w -qAt -v ON_ERROR_STOP=1 -tA -c "BEGIN READ ONLY; ${sql}; COMMIT;" 2>/dev/null \
    | head -n1 | tr -d '[:space:]'
}

# ── Phase « post » : fermeture publique, une fois le proxy démarré ────────────
# Contrôle DISTINCT de la sonde 2 : celle-ci prouve que le PROXY masque la route.
# Viser une seconde fois l'autorité ne prouverait rien sur l'exposition publique.
assert_public_closure() {
  [[ -n "$read_dev" ]] || die "jeton de lecture absent du développement"

  # Le proxy doit réellement tourner : sans lui, cette assertion est sans objet
  # et l'afficher comme réussie serait un mensonge.
  local proxy_id
  proxy_id="$(compose ps -q proxy 2>/dev/null | tr -d '[:space:]')"
  [[ -n "$proxy_id" ]] || die "le proxy n'est pas démarré : la fermeture publique ne peut pas être vérifiée."
  [[ "$(docker inspect --format '{{.State.Status}}' "$proxy_id" 2>/dev/null | tr -d '[:space:]')" == "running" ]] \
    || die "le proxy n'est pas en cours d'exécution : la fermeture publique ne peut pas être vérifiée."

  # « --resolve » attend une ADRESSE, pas un nom de service : on relève l'IPv4 du
  # conteneur proxy depuis le réseau interne, puis on l'écrit dans la
  # configuration. L'URL garde le nom d'hôte de l'exploitant, donc l'en-tête Host
  # et le SNI restent ceux du site publié ; le port visé est le 443 INTERNE,
  # indépendant du port externe choisi (c'est Compose qui fait la correspondance).
  local proxy_ip
  if ! proxy_ip="$(instance_proxy_ip)"; then
    die "sonde publique : résolution du proxy impossible."
  fi
  proxy_ip="$(printf '%s' "$proxy_ip" | tr -d '[:space:]')"
  [[ "$proxy_ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] \
    || die "sonde publique : adresse IPv4 du proxy invalide ou vide (${proxy_ip})."

  # HTTP/1.1 imposé. Le proxy répond 404 sans attendre le corps de la requête ;
  # en HTTP/2 il referme alors le flux (RST_STREAM), ce que le curl de l'image
  # (7.88) rapporte comme une erreur de transport 92 environ une fois sur six
  # — mesuré : 5 échecs sur 30 en HTTP/2, aucun sur 30 en HTTP/1.1. L'assertion
  # porte sur le statut rendu par le proxy, pas sur la version du protocole.
  printf 'url = "https://%s:443/api/internal/identity/identities/get-status"\nrequest = "POST"\nhttp1.1\nheader = "content-type: application/json"\nheader = "authorization: Bearer %s"\ndata = "{\\"subjectId\\":\\"%s\\"}"\nresolve = "%s:443:%s"\ninsecure\nsilent\nshow-error\nmax-time = 5\nwrite-out = "%%{http_code}"\n' \
    "$TEMPO_LAN_HOST" "$read_dev" "$PROBE_ID" "$TEMPO_LAN_HOST" "$proxy_ip" >"${probe_dir}/public.conf"
  chmod 600 "${probe_dir}/public.conf"
  copy_into_container "${probe_dir}/public.conf" tempo-dev /tmp/tempo-public-probe.conf
  COPIED_IN_CONTAINER+=("tempo-dev::/tmp/tempo-public-probe.conf")

  local public_code public_exit
  if public_code="$(compose exec -T tempo-dev curl --config /tmp/tempo-public-probe.conf -o /dev/null 2>/dev/null)"; then
    public_exit=0
  else
    public_exit=$?
  fi
  public_code="$(printf '%s' "$public_code" | tr -d '[:space:]')"
  remove_from_container tempo-dev /tmp/tempo-public-probe.conf
  if (( public_exit != 0 )); then
    # Ne publier que le code de sortie et un statut HTTP à trois chiffres :
    # ni configuration privée, ni stderr brut, ni sortie de transport arbitraire.
    [[ "$public_code" =~ ^[0-9]{3}$ ]] || public_code=indisponible
    die "sonde publique : échec du transport (code sonde ${public_exit}, statut HTTP ${public_code}) — la fermeture n'est pas prouvée."
  fi
  case "$public_code" in
    ''|*[!0-9]*) die "sonde publique : aucun statut HTTP valide renvoyé" ;;
  esac
  [[ ${#public_code} -eq 3 ]] || die "sonde publique : statut HTTP inattendu"
  [[ "$public_code" == "404" ]] \
    || die "le proxy publie la route interne (statut ${public_code}) : elle doit répondre 404 côté client."

  ok "Route interne prouvée fermée côté proxy public (${proxy_ip})"
}

case "$PHASE" in
  pre)  prove_before_publication ;;
  post) assert_public_closure ;;
  all)  prove_before_publication; assert_public_closure ;;
esac
