#!/usr/bin/env bash
# install-tempo.sh — installe une instance Tempo locale autonome sur Debian ou
# Ubuntu, avec Docker Compose. Instance indépendante du VPS : aucune donnée,
# aucun secret, aucun réseau partagé avec la production hébergée.
#
# Relançable : ne régénère jamais les secrets, ne touche jamais aux volumes
# existants, ne réinitialise aucune base, ne recrée aucun administrateur, ne
# change aucune adresse. N'exécute ni « docker compose down -v », ni « docker
# system prune », ni une suppression de volume étranger.
#
# Installation :
#   sudo ./deploy/linux/bin/install-tempo.sh \
#     --state-dir /var/lib/tempo-linux \
#     --lan-host tempo.lan --lan-bind 192.168.1.50 \
#     --organization nova --admin-email admin@nova.lan \
#     --admin-first-name Administrateur --admin-last-name Tempo
#
# Installation avec création du compte dans le navigateur (aucune identité
# d'administrateur n'est demandée ici) :
#   sudo ./deploy/linux/bin/install-tempo.sh \
#     --state-dir /var/lib/tempo-linux --lan-host 192.168.1.50 --first-run-setup
#
# Relance (aucun paramètre d'installation à reprendre) :
#   sudo ./deploy/linux/bin/install-tempo.sh --state-dir /var/lib/tempo-linux
#
# Options :
#   --state-dir DIR            répertoire d'état de l'instance (obligatoire)
#   --pack-root DIR            racine du pack (défaut : racine de ce dépôt)
#   --lan-host HÔTE            nom ou IP servi par le proxy
#   --lan-bind ADRESSE         adresse d'écoute sur l'hôte (0.0.0.0, localhost ou IP)
#   --https-port N / --http-port N
#   --organization NOM         organisation créée (minuscules, chiffres, tirets)
#   --admin-email COURRIEL     courriel de l'administrateur
#   --admin-first-name PRÉNOM / --admin-last-name NOM
#   --first-run-setup          ne crée PAS l'administrateur de production : Tempo
#                              ouvre son assistant de première installation au
#                              premier lancement, protégé par un code affiché en fin
#                              d'installation. --organization devient facultatif
#                              (identifiant technique, défaut « tempo ») et les
#                              options --admin-* sont refusées
#   --offline-dir DIR          dossier « offline » d'un paquet hors ligne : Docker,
#                              les images et Node viennent de lui, rien n'est
#                              téléchargé (posé par le lanceur hors ligne)
#   --non-interactive          aucune question ; échoue si une information manque
#   --assistant                ouvre l'assistant interactif en terminal français,
#                              qui questionne, valide, résume, confirme, puis
#                              rappelle CE même installateur — rien n'est dupliqué
#   --help                     affiche cette aide
set -Eeuo pipefail
ORIGINAL_ARGS=("$@")

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"

NON_INTERACTIVE=0
LAN_HOST="" LAN_BIND="" HTTPS_PORT="443" HTTP_PORT="80"
ORGANIZATION="" ADMIN_EMAIL="" ADMIN_FIRST="" ADMIN_LAST=""
SKIP_DOCKER_INSTALL=0
ADMIN_SETUP=""
ADMIN_IDENTITY_GIVEN=0
TEMPO_OFFLINE_DIR="${TEMPO_OFFLINE_DIR:-}"
INSTALL_PROFILE=standard
PACK_ROOT="${TEMPO_PACK_ROOT:-$(cd "${HERE}/../../.." && pwd)}"

usage() { sed -n '2,48p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

# Sélecteur explicite de l'assistant : testé AVANT l'analyse des options, pour
# que « --assistant --help » montre l'aide de l'assistant. Les options courantes
# ne sont ni retirées ni réinterprétées : l'assistant relaie ce même binaire.
for _selector in "$@"; do
  if [[ "$_selector" == "--assistant" ]]; then
    exec bash "${HERE}/tempo-install-wizard.sh" "$@"
  fi
done

while (( $# )); do
  case "$1" in
    --disposable-test) INSTALL_PROFILE=disposable-test ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --lan-host) LAN_HOST="${2:?}"; shift ;;
    --lan-bind) LAN_BIND="${2:?}"; shift ;;
    --https-port) HTTPS_PORT="${2:?}"; shift ;;
    --http-port) HTTP_PORT="${2:?}"; shift ;;
    --organization) ORGANIZATION="${2:?}"; shift ;;
    --admin-email) ADMIN_EMAIL="${2:?}"; ADMIN_IDENTITY_GIVEN=1; shift ;;
    --admin-first-name) ADMIN_FIRST="${2:?}"; ADMIN_IDENTITY_GIVEN=1; shift ;;
    --admin-last-name) ADMIN_LAST="${2:?}"; ADMIN_IDENTITY_GIVEN=1; shift ;;
    --first-run-setup) ADMIN_SETUP=first-run ;;
    --offline-dir) TEMPO_OFFLINE_DIR="${2:?}"; shift ;;
    --pack-root) PACK_ROOT="${2:?}"; shift ;;
    --skip-docker-install) SKIP_DOCKER_INSTALL=1 ;;
    --help|-h) usage ;;
    *) die "Option inconnue : $1 (voir --help)." ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" ]] || die "--state-dir est obligatoire (répertoire d'état de l'instance)."
validate_state_directory "$TEMPO_STATE_DIR"
if [[ "$ADMIN_SETUP" == first-run && "$ADMIN_IDENTITY_GIVEN" == 1 ]]; then
  die "--first-run-setup : l'administrateur est créé dans le navigateur au premier lancement. Retirez --admin-email, --admin-first-name et --admin-last-name, ou retirez --first-run-setup."
fi

# Installation hors ligne : le dossier « offline » du paquet fournit Node, Docker
# et les images. Il est contrôlé avant tout usage, plus bas.
OFFLINE=0
OFFLINE_BUNDLE=0
if [[ -n "$TEMPO_OFFLINE_DIR" ]]; then
  [[ "$TEMPO_OFFLINE_DIR" == /* && -d "$TEMPO_OFFLINE_DIR" ]] \
    || die "--offline-dir doit désigner, par un chemin absolu, le dossier « offline » extrait d'un paquet hors ligne."
  TEMPO_OFFLINE_DIR="$(cd "$TEMPO_OFFLINE_DIR" && pwd -P)"
  export TEMPO_OFFLINE_DIR
  OFFLINE=1
  # shellcheck source=../lib/offline.sh
  source "${HERE}/../lib/offline.sh"
  tempo_runtime_path
fi

if [[ "$INSTALL_PROFILE" == disposable-test ]]; then
  [[ "${TEMPO_ALLOW_DISPOSABLE_TEST:-}" == 1 && "$TEMPO_STATE_DIR" == /*_test ]] || die "Profil jetable : opt-in TEMPO_ALLOW_DISPOSABLE_TEST=1 et chemin absolu suffixé _test requis."
  LAN_HOST=tempo.test LAN_BIND=127.0.0.1 HTTPS_PORT=443 HTTP_PORT=80
fi
SECRETS_DIR="${TEMPO_STATE_DIR}/secrets"
SUDO=""

# ── 1. Pré-vol de l'hôte ─────────────────────────────────────────────────────
# if/else et non « && … || … » : avec ce dernier, une commande qui échoue sans
# sudo était relancée une SECONDE fois sous sudo.
priv() {
  if [[ -z "$SUDO" ]]; then
    "$@"
  else
    command -v sudo >/dev/null 2>&1 || die "sudo requis pour cette opération (ou exécutez en root)."
    if (( NON_INTERACTIVE )); then sudo -n -- "$@"; else sudo -- "$@"; fi
  fi
}

info "Vérification de l'hôte"
[[ -r /etc/os-release ]] || die "Système non reconnu : /etc/os-release absent (Debian ou Ubuntu attendu)."
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}" in
  debian|ubuntu) ok "Distribution supportée : ${PRETTY_NAME:-${ID}}" ;;
  *) die "Distribution non prise en charge : ${ID} (Debian ou Ubuntu attendu)." ;;
esac
[[ "${EUID}" -eq 0 ]] || SUDO="sudo"

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64) DOCKER_ARCH=amd64 ;;
  aarch64|arm64) DOCKER_ARCH=arm64 ;;
  *) die "Architecture non prise en charge : ${ARCH} (amd64 ou arm64)." ;;
esac
ok "Architecture : ${DOCKER_ARCH}"

apt_install() {
  info "Installation de paquets manquants : $*"
  priv apt-get update -qq
  priv env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
}

if (( OFFLINE )); then
  # Hors ligne : Node vient du paquet, et le paquet est contrôlé AVANT que quoi
  # que ce soit en soit installé. « get » vérifie aussi l'inventaire du pack.
  info "Installation hors ligne : aucune ressource ne sera téléchargée"
  require_cmd node sha256sum tar
  [[ -f "${PACK_ROOT}/MANIFEST.json" ]] \
    || die "Une installation hors ligne part d'un pack livré (MANIFEST.json), pas d'un dépôt de sources."
  OFFLINE_PACK_VERSION="$(node "${HERE}/tempo-release.mjs" get "$PACK_ROOT" version)" \
    || die "Pack illisible ou altéré : contrôle d'intégrité refusé."
  OFFLINE_PACK_SHA="$(node "${HERE}/tempo-release.mjs" get "$PACK_ROOT" sourceSha)" \
    || die "Pack illisible ou altéré : contrôle d'intégrité refusé."
  OFFLINE_BUNDLE=1
  if [[ -f "${TEMPO_STATE_DIR}/instance.json" ]] \
    && [[ "$(offline_get packVersion 2>/dev/null || true)" != "$OFFLINE_PACK_VERSION" ]]; then
    # Relance d'une instance par un fichier d'installation d'une AUTRE version :
    # la relance n'a besoin d'aucune ressource du paquet (Docker et les images
    # sont en place). Le paquet est laissé de côté, jamais mélangé à ce pack.
    warn "Relance de l'instance installée (${OFFLINE_PACK_VERSION}) : le paquet hors ligne de ce fichier porte une autre version et n'est pas utilisé. Pour mettre à jour, voir l'option --extract-to du fichier d'installation."
    OFFLINE_BUNDLE=0
  else
    offline_verify_bundle "$OFFLINE_PACK_VERSION" "$OFFLINE_PACK_SHA" "$DOCKER_ARCH"
    ok "Paquet hors ligne vérifié (${OFFLINE_PACK_VERSION}, ${DOCKER_ARCH})"
    offline_install_runtime
    if [[ "$SKIP_DOCKER_INSTALL" != "1" ]]; then
      offline_install_docker
    fi
  fi
  command -v openssl >/dev/null 2>&1 \
    || die "openssl est absent de cet hôte et Docker y était déjà installé : installez le paquet « openssl » de la distribution, puis relancez."
  require_cmd openssl node
else
# Outils attendus par ce script : openssl (génération de secrets), node
# (validateur d'état et lecture du manifeste), curl (téléchargements signés).
missing=()
for tool in openssl node curl; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
if (( ${#missing[@]} )); then
  [[ "$SKIP_DOCKER_INSTALL" == "1" ]] && die "Outils manquants : ${missing[*]} (installation refusée par --skip-docker-install)."
  # node sous Debian/Ubuntu arrive avec npm ; seul le binaire node est utilisé ici.
  apt_install openssl ca-certificates curl nodejs npm
fi
require_cmd openssl node curl
fi

# Clé officielle en .asc puis « gpg --dearmor » : c'est le flux pris en charge
# par Docker. Enregistrer la clé ASCII sous un nom en .gpg la rend inutilisable
# par apt.
configure_docker_apt_repo() {
  require_cmd gpg
  priv install -d -m 0755 /etc/apt/keyrings
  local asc gpg
  asc="$(mktemp)"; gpg="$(mktemp)"
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o "$asc" \
    || die "Téléchargement de la clé Docker impossible."
  gpg --batch --yes --dearmor -o "$gpg" "$asc" \
    || die "Déchiffrement de la clé Docker impossible (gpg --dearmor)."
  priv install -m 0644 "$gpg" /etc/apt/keyrings/docker.gpg
  rm -f -- "$asc" "$gpg"
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$ID" "${VERSION_CODENAME}" \
    | priv tee /etc/apt/sources.list.d/docker.list >/dev/null
  priv apt-get update -qq
}

if [[ "$SKIP_DOCKER_INSTALL" != "1" && "$OFFLINE" == 0 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    info "Docker Engine absent : installation depuis le dépôt officiel Docker"
    apt_install ca-certificates curl gnupg
    configure_docker_apt_repo
    apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  elif ! docker compose version >/dev/null 2>&1; then
    # Chemin distinct : Docker Engine est déjà là, seul le plugin Compose manque.
    # Un Engine installé sans le dépôt officiel n'a pas ce paquet : on le
    # configure avant de l'exiger.
    info "Plugin Docker Compose absent : installation du plugin seul"
    apt_install ca-certificates curl gnupg
    [[ -f /etc/apt/sources.list.d/docker.list ]] || configure_docker_apt_repo
    apt_install docker-compose-plugin
  fi
fi
require_cmd docker
docker compose version >/dev/null 2>&1 || die "Le plugin Docker Compose est manquant."
ensure_docker_access
if (( TEMPO_DOCKER_REEXEC )); then
  info "Accès Docker confirmé avec sudo : reprise de l'installation complète sous ce même daemon local"
  sudo_options=()
  (( NON_INTERACTIVE == 0 )) || sudo_options=(-n)
  # Seuls ces deux sélecteurs non secrets traversent sudo. Le contexte explicite
  # garantit que root utilise la même socket, sans changement de groupe ni chmod.
  safe_test_opt_in=0
  [[ "$INSTALL_PROFILE" != disposable-test ]] || safe_test_opt_in=1
  exec sudo "${sudo_options[@]}" -- env \
    "TEMPO_ALLOW_DISPOSABLE_TEST=${safe_test_opt_in}" \
    "TEMPO_OFFLINE_DIR=${TEMPO_OFFLINE_DIR}" \
    "DOCKER_HOST=${TEMPO_DOCKER_ENDPOINT}" DOCKER_CONTEXT= \
    bash "${HERE}/install-tempo.sh" "${ORIGINAL_ARGS[@]}" \
    --state-dir "$TEMPO_STATE_DIR" --pack-root "$PACK_ROOT"
fi

# ── 2. Intégrité du pack et garde de version ─────────────────────────────────
info "Contrôle d'intégrité du pack"
[[ -d "$PACK_ROOT" ]] || die "Répertoire de pack introuvable : ${PACK_ROOT}"
PACK_ROOT="$(cd "$PACK_ROOT" && pwd -P)"
SCRIPT_PACK_ROOT="$(cd "${HERE}/../../.." && pwd -P)"
[[ "$PACK_ROOT" == "$SCRIPT_PACK_ROOT" ]] || die "Le pack source doit être celui de cet installateur. Lancez install-tempo.sh depuis l'archive cible ; aucun mélange de SHA, Dockerfile ou verrou d'images n'est permis."

# Contexte de construction ASSAINI : jamais le répertoire de travail (il peut
# porter un .env, node_modules ou un arbre modifié).
prepare_build_context() {
  if [[ -f "${PACK_ROOT}/MANIFEST.json" && -f "${PACK_ROOT}/SHA256SUMS.txt" ]]; then
    node "${HERE}/tempo-release.mjs" verify "$PACK_ROOT" >/dev/null
    BUILD_CONTEXT="$PACK_ROOT"
    SOURCE_SHA="$(node -e 'process.stdout.write(String(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).sourceCommit??""))' "${PACK_ROOT}/MANIFEST.json")"
    PACK_VERSION="$(node -e 'process.stdout.write(String(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version??""))' "${PACK_ROOT}/MANIFEST.json")"
  elif git -C "$PACK_ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    [[ -z "$(git -C "$PACK_ROOT" status --porcelain --untracked-files=no)" ]] \
      || die "Arbre de travail modifié : construisez depuis une archive, ou un commit propre."
    SOURCE_SHA="$(git -C "$PACK_ROOT" rev-parse HEAD)"
    PACK_VERSION="git-${SOURCE_SHA:0:7}"
    BUILD_CONTEXT="$(mktemp -d)"
    git -C "$PACK_ROOT" archive --format=tar "$SOURCE_SHA" | tar -x -C "$BUILD_CONTEXT"
    ok "Contexte de construction exporté depuis le commit ${SOURCE_SHA:0:12}"
  else
    die "Ni archive (MANIFEST.json + SHA256SUMS.txt), ni dépôt git propre : impossible de construire un contexte sain."
  fi
  validate_sha "$SOURCE_SHA"
  # Aucun secret, aucune dépendance, aucun état d'hôte ne doit passer dans l'image.
  # « if » et non « [[ … ]] && die » : avec la forme courte, la condition fausse
  # de la DERNIÈRE itération laissait la boucle — puis la fonction — sur le statut
  # 1. L'appelant, sous « set -e », mourait alors sur une archive parfaitement
  # valide, avant même la création de l'état et des conteneurs.
  for forbidden in .env node_modules .git; do
    if [[ -e "${BUILD_CONTEXT}/${forbidden}" ]]; then
      die "Le contexte de construction contient ${forbidden} : refus."
    fi
  done
  # Réussite explicite : une fonction qui a validé doit le dire, sans laisser le
  # statut de sa dernière garde décider de l'avenir de l'installation.
  return 0
}
prepare_build_context
ok "Pack ${PACK_VERSION} (source ${SOURCE_SHA:0:12})"

# Verrou d'images : aucune référence non épinglée n'est acceptée, sans bypass.
PG_IMAGE="$(lock_ref postgres)"
CADDY_IMAGE="$(lock_ref caddy)"
NODE_IMAGE="$(lock_ref node)"
ok "Images épinglées : postgres, caddy, node"

# Sérialise installation/mise à jour : un seul propriétaire touche l'état.
install -d -m 0700 "$TEMPO_STATE_DIR"
INSTALL_LOCK="${TEMPO_STATE_DIR}/.release-operation.lock"
mkdir "$INSTALL_LOCK" 2>/dev/null || die "Une opération d'installation ou de release est déjà active."
printf '%s\n' "$$" >"$INSTALL_LOCK/pid"
cleanup_install() {
  [[ "$(cat "$INSTALL_LOCK/pid" 2>/dev/null || true)" != "$$" ]] || rm -rf -- "$INSTALL_LOCK"
}
trap cleanup_install EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── 3. Paramètres d'exploitation ─────────────────────────────────────────────
ask() { # ask VAR "libellé" "défaut" OBLIGATOIRE
  local __name="$1" __label="$2" __default="${3:-}" __required="${4:-0}" __answer
  if (( NON_INTERACTIVE )) || [[ ! -t 0 ]]; then
    printf -v "$__name" '%s' "${!__name:-$__default}"
  else
    read -r -p "${__label} [${__default:-obligatoire}] : " __answer
    printf -v "$__name" '%s' "${__answer:-${!__name:-$__default}}"
  fi
  if [[ -z "${!__name}" && "$__required" == "1" ]]; then
    die "${__label} est obligatoire (option en ligne de commande ou saisie interactive)."
  fi
}

EXISTING_INSTANCE=0
[[ -f "${TEMPO_STATE_DIR}/instance.json" ]] && EXISTING_INSTANCE=1

if (( EXISTING_INSTANCE )); then
  # Relance : les paramètres d'installation ne sont ni redemandés ni modifiables,
  # les secrets et la configuration sont conservés. Une relance avec un AUTRE
  # pack est refusée : elle construirait une image neuve sous l'étiquette de
  # l'ancienne et ferait mentir l'état.
  state_load
  state_export
  [[ "$INSTALL_PROFILE" == "$TEMPO_PROFILE" ]] || die "Le profil ne peut pas changer à la relance."
  [[ -z "$ADMIN_SETUP" || "$ADMIN_SETUP" == "$TEMPO_ADMIN_SETUP" ]] \
    || die "Cette instance a été installée avec un administrateur créé par l'installateur : --first-run-setup ne s'applique qu'à une instance neuve."
  [[ "$(state_get release.version)" == "$PACK_VERSION" ]] \
    || die "Instance installée avec la version « $(state_get release.version) », pack courant « ${PACK_VERSION} ». Utilisez tempo-update.sh."
  [[ "$(state_get release.sourceSha)" == "$SOURCE_SHA" ]] \
    || die "Instance installée depuis le commit $(state_get release.sourceSha), pack courant ${SOURCE_SHA}. Utilisez tempo-update.sh."
  ok "Instance existante reconnue : ${TEMPO_INSTANCE_ID} (version ${PACK_VERSION}, aucun paramètre modifié)"
else
  ask LAN_HOST "Adresse ou nom LAN servi aux clients" "" 1
  ask LAN_BIND "Adresse d'écoute sur l'hôte (0.0.0.0 ou une IP locale)" "0.0.0.0" 0
  ask HTTPS_PORT "Port HTTPS publié" "443" 0
  ask HTTP_PORT "Port HTTP de redirection publié" "80" 0
  if [[ "$ADMIN_SETUP" == first-run ]]; then
    # Ni organisation ni administrateur ne sont demandés : l'assistant de Tempo
    # s'en charge au premier lancement. Seul l'identifiant technique de
    # l'organisation est fixé ici, parce que PROD et DEV doivent le partager.
    ORGANIZATION="${ORGANIZATION:-tempo}"
  else
    ask ORGANIZATION "Nom de l'organisation principale" "" 1
    ask ADMIN_EMAIL "Courriel de connexion de l'administrateur" "" 1
    ask ADMIN_FIRST "Prénom de l'administrateur" "Administrateur" 0
    ask ADMIN_LAST "Nom de l'administrateur" "Tempo" 0
  fi

  # Les valeurs composées uniquement de chiffres et de points doivent être
  # des IPv4 complètes : ne pas accepter « 1.2.3 » comme nom d'hôte.
  case "$LAN_HOST" in
    *[!0-9.]*) validate_hostname "$LAN_HOST" ;;
    *) validate_ipv4 "$LAN_HOST" ;;
  esac
  validate_bind "$LAN_BIND"
  validate_port "$HTTPS_PORT" "Port HTTPS"
  validate_port "$HTTP_PORT" "Port HTTP"
  (( HTTPS_PORT != HTTP_PORT )) || die "Les ports HTTP et HTTPS doivent être distincts."
  # Le slug de l'organisation est partagé par PROD et DEV : l'ouverture
  # automatique d'un compte DEV compare l'origine déclarée par l'hôte au slug.
  ORGANIZATION="$(printf '%s' "$ORGANIZATION" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9-' '-')"
  ORGANIZATION="${ORGANIZATION#-}"; ORGANIZATION="${ORGANIZATION%-}"
  validate_slug "$ORGANIZATION" "Nom d'organisation"
  # Aucun courriel à valider quand le compte naît dans le navigateur. Les prénom
  # et nom, eux, gardent leurs valeurs génériques : ce sont ceux des comptes
  # techniques de DEV et STAGING, et ils passent le même contrôle.
  if [[ "$ADMIN_SETUP" != first-run ]]; then
    validate_email "$ADMIN_EMAIL"
  fi
  ADMIN_FIRST="${ADMIN_FIRST:-Administrateur}"; ADMIN_LAST="${ADMIN_LAST:-Tempo}"
  # Le prénom et le nom sont validés par le validateur d'état lui-même, et par
  # lui seul. La copie bash (« ^[A-Za-zÀ-ÿ' -]{1,60}$ ») dépendait de la
  # collation de la locale : rendue par Bash sous C.UTF-8 comme sous en_US.UTF-8,
  # elle sortait en erreur de regex (statut 2) sur TOUTES les valeurs, « Admin »
  # compris, et faisait échouer l'installation avant l'état et les conteneurs.
  # Rien n'est masqué : aucune locale n'est forcée, et la règle refusant chiffres,
  # ponctuation et caractères de contrôle est exactement celle qui écrira l'état.
  node "${HERE}/tempo-state.mjs" check-person-name "$ADMIN_FIRST" \
    || die "Prénom de l'administrateur invalide : lettres accentuées comprises, espace, trait d’union et apostrophe, de 1 à 60 caractères."
  node "${HERE}/tempo-state.mjs" check-person-name "$ADMIN_LAST" \
    || die "Nom de l'administrateur invalide : lettres accentuées comprises, espace, trait d’union et apostrophe, de 1 à 60 caractères."

  INSTANCE_ID="$(node "${HERE}/tempo-state.mjs" new-instance-id)"
  PUBLISHED_ORIGIN="https://${LAN_HOST}"
  [[ "$HTTPS_PORT" == "443" ]] || PUBLISHED_ORIGIN="https://${LAN_HOST}:${HTTPS_PORT}"

  # L'état n'est écrit que par l'implémentation EXPORTÉE de tempo-state.mjs :
  # l'installateur et les tests appellent la même commande, avec les mêmes
  # arguments. L'écriture est atomique (validée avant renommage) : une
  # initialisation qui échoue ne laisse aucun état partiel qui empoisonnerait
  # toutes les relances. Les noms de projet, réseau, volumes et l'étiquette
  # d'image sont dérivés par le validateur, jamais fabriqués ici.
  install -d -m 0700 "$TEMPO_STATE_DIR"
  AUTHORITY_URL=http://tempo-prod:3000/api/internal/identity
  [[ "$INSTALL_PROFILE" != disposable-test ]] || AUTHORITY_URL=http://127.0.0.1:3010/api/internal/identity
  # L'identité de l'administrateur n'entre dans l'état que si c'est
  # l'installateur qui le crée ; sinon l'état porte « adminSetup=first-run ».
  if [[ "$ADMIN_SETUP" == first-run ]]; then
    ADMIN_STATE_ARGS=("adminSetup=first-run")
  else
    ADMIN_STATE_ARGS=("adminEmail=${ADMIN_EMAIL}" "adminFirstName=${ADMIN_FIRST}" "adminLastName=${ADMIN_LAST}")
  fi
  node "${HERE}/tempo-state.mjs" init "${TEMPO_STATE_DIR}/instance.json" "$INSTANCE_ID" \
    "profile=${INSTALL_PROFILE}" "lanHost=${LAN_HOST}" "lanBind=${LAN_BIND}" \
    "httpsPort=${HTTPS_PORT}" "httpPort=${HTTP_PORT}" \
    "organization=${ORGANIZATION}" "${ADMIN_STATE_ARGS[@]}" \
    "devAdminLogin=admin" "authorityUrl=${AUTHORITY_URL}" \
    "version=${PACK_VERSION}" "sourceSha=${SOURCE_SHA}" \
    "postgresImage=${PG_IMAGE}" "caddyImage=${CADDY_IMAGE}" >/dev/null \
    || die "Initialisation de l'état d'instance refusée (aucun fichier partiel écrit)."
  if [[ "$INSTALL_PROFILE" == disposable-test ]]; then (umask 077; printf '%s\n' "$INSTANCE_ID" >"${TEMPO_STATE_DIR}/.disposable-test"); fi
  state_load
  state_export
  ok "Instance créée : ${TEMPO_INSTANCE_ID} (préfixes stables, indépendants du source)"
fi

# Arborescence de l'instance : le mode de chaque répertoire est décidé par
# create_instance_layout (lib/common.sh), la MÊME fonction que testent les
# tests unitaires. Les répertoires montés dans un conteneur (initdb,
# initdb-test, caddy) sont en 0755 pour rester traversables par l'UID 999 de
# PostgreSQL ; le reste (état, secrets, sauvegardes, reçus) reste 0700.
create_instance_layout "$TEMPO_STATE_DIR"
export TEMPO_INSTALL_LOG="${TEMPO_STATE_DIR}/install.log"
touch "$TEMPO_INSTALL_LOG"; chmod 0600 "$TEMPO_INSTALL_LOG"
log "install-tempo.sh (pack ${PACK_VERSION}, ${DOCKER_ARCH}, instance ${TEMPO_INSTANCE_ID})"

# Fichiers d'instance recopiés dans le répertoire de l'instance : c'est lui que
# Compose lit (project-directory), donc un sous-ordre isolé reconstruit la pile.
preserve_managed_file() {
  local source="$1" target="$2" mode="$3"
  if [[ -e "$target" ]]; then
    cmp -s "$source" "$target" || die "Configuration existante différente : ${target}. Aucun écrasement automatique."
  else
    install -m "$mode" "$source" "$target"
  fi
}
# Le fichier du proxy n'est plus une copie figée : il est rendu par lib/proxy.sh
# (toute adresse) et tenu à jour avec le certificat, à l'étape du proxy. Ici, une
# instance neuve reçoit seulement son premier rendu — le conteneur du proxy le
# monte, il doit exister avant lui. Un fichier d'ancien format reste en place
# jusqu'à sa conversion : l'autorité qui le servait est d'abord reprise.
# shellcheck source=../lib/proxy.sh
source "${HERE}/../lib/proxy.sh"
if [[ "$(proxy_format)" == 0 ]]; then
  proxy_render_caddyfile "$(proxy_caddyfile)"
  chmod 0644 "$(proxy_caddyfile)"
fi
preserve_managed_file "${TEMPO_COMPOSE_DIR}/initdb/01-roles-databases.sh" "${TEMPO_STATE_DIR}/initdb/01-roles-databases.sh" 0755
preserve_managed_file "${TEMPO_COMPOSE_DIR}/initdb-test/01-roles-databases.sh" "${TEMPO_STATE_DIR}/initdb-test/01-roles-databases.sh" 0755

# Fichier d'environnement Compose, régénéré à chaque exécution à partir de l'état
# validé (il ne contient AUCUN secret, seulement des noms et des images).
state_write_compose_env

# ── 4. Secrets : générés une seule fois, jamais remplacés ────────────────────
info "Secrets d'exploitation"
ENV_SECRETS="${SECRETS_DIR}/env.secrets"

# Écriture unique : une relance relit les valeurs en place et ne les remplace
# jamais. Une valeur absente est une erreur explicite, pas une régénération.
ensure_secret_file() { # ensure_secret_file CHEMIN PAIRE...
  local file="$1"; shift
  if [[ -e "$file" ]]; then
    for pair in "$@"; do
      secret_value "$file" "${pair%%=*}" >/dev/null
    done
    return 0
  fi
  local content="" pair key kind value
  for pair in "$@"; do
    key="${pair%%=*}"
    kind="${pair#*=}"
    case "$kind" in
      hex32) value="$(generate_secret 32)" ;;
      hex20) value="$(generate_secret 20)" ;;
      # Clé AES de Next.js : 32 octets EN BASE64, pas du hexadécimal. Un hex32
      # décoderait en 16 octets et la chiffrement des actions server échouerait
      # à l'usage, bien plus tard que l'installation.
      b64_32) value="$(openssl rand -base64 32 | tr -d '\n')" ;;
      *) die "genre de secret inconnu : ${kind}" ;;
    esac
    content+="${key}=${value}"$'\n'
  done
  write_once "$file" "${content%$'\n'}"
}

# Magasin UNIQUE des secrets bruts. Les fichiers consommés par les conteneurs
# (env.postgres, env.prod, …) sont des RENDUS dérivés, jamais la source.
ensure_secret_file "$ENV_SECRETS" \
  POSTGRES_PASSWORD=hex32 OPERATOR_PASSWORD=hex32 BOOTSTRAP_PASSWORD=hex32 \
  PROD_DB_PASSWORD=hex32 DEV_DB_PASSWORD=hex32 STAGING_DB_PASSWORD=hex32 \
  SSO_SECRET_KEY_PROD=hex32 MAIL_ACTION_SECRET_PROD=hex32 NEXT_KEY_PROD=b64_32 \
  SSO_SECRET_KEY_DEV=hex32 MAIL_ACTION_SECRET_DEV=hex32 NEXT_KEY_DEV=b64_32 \
  SSO_SECRET_KEY_STAGING=hex32 MAIL_ACTION_SECRET_STAGING=hex32 NEXT_KEY_STAGING=b64_32 \
  PROD_ADMIN_PASSWORD=hex20 DEV_ADMIN_PASSWORD=hex20 STAGING_ADMIN_PASSWORD=hex20 \
  IDENTITY_READ_TOKEN=hex32 IDENTITY_HOST_TOKEN=hex32

# Une clé d'actions server invalide ne se voit qu'au premier formulaire soumis :
# elle est contrôlée à l'installation comme à la relance.
for env in PROD DEV STAGING; do
  decoded_bytes="$(secret_value "$ENV_SECRETS" "NEXT_KEY_${env}" \
    | openssl base64 -d -A 2>/dev/null | wc -c | tr -d '[:space:]')"
  [[ "$decoded_bytes" == "32" ]] \
    || die "NEXT_KEY_${env} n'est pas une clé AES de 32 octets encodée en base64."
done

# Le jeton de lecture est PARTAGÉ entre PROD et DEV (garde de la transition :
# des jetons différents rendent le jeton DEV invérifiable). Le jeton d'écriture
# reste détenu par le seul hôte, et ne doit jamais égaler le jeton de lecture.
READ_TOKEN="$(secret_value "$ENV_SECRETS" IDENTITY_READ_TOKEN)"
HOST_TOKEN="$(secret_value "$ENV_SECRETS" IDENTITY_HOST_TOKEN)"
[[ "$READ_TOKEN" != "$HOST_TOKEN" ]] || die "Jeton de lecture identique au jeton d'écriture : configuration refusée."
case "$READ_TOKEN$HOST_TOKEN" in
  *[!a-f0-9]*) die "Jetons d'autorité dans un format non attendu." ;;
esac

# ── 5. Rendu des fichiers d'environnement ────────────────────────────────────
# Le rendu vit dans lib/render.sh : l'installateur et la suite de tests appellent
# le MÊME code. Aucun gabarit ne sort avec un jeton non résolu.
# shellcheck source=../lib/render.sh
source "${HERE}/../lib/render.sh"

export TEMPO_SECRETS_DIR="$SECRETS_DIR"
export TEMPO_ORGANIZATION="$(state_get organization)"
export TEMPO_DEV_ADMIN_LOGIN="$(state_get devAdminLogin)"
export TEMPO_AUTHORITY_URL="$(state_get authorityUrl)"
export TEMPO_IDENTITY_READ_TOKEN="$READ_TOKEN"
export TEMPO_IDENTITY_HOST_TOKEN="$HOST_TOKEN"

info "Fichiers d'environnement des trois environnements"
render_postgres_env "${SECRETS_DIR}/env.postgres"
for env in prod dev staging; do
  render_app_env "$env" "${SECRETS_DIR}/env.${env}"
done
render_proxy_env "${SECRETS_DIR}/env.proxy"

# Première installation dans le navigateur : le code qui ouvre l'assistant est
# généré une seule fois, comme les autres secrets. Seule son empreinte ira en
# base (tempo-bootstrap.sh) ; le code lui-même ne quitte pas ce fichier 0600 et
# l'écran final de l'installateur.
if [[ "$TEMPO_ADMIN_SETUP" == first-run && ! -f "$(first_run_code_file)" ]]; then
  FIRST_RUN_CODE="$(generate_setup_code)"
  ( umask 077; cat >"$(first_run_code_file)" <<EOF
# Code de première installation de Tempo — demandé par l'assistant du navigateur.
# 0600. Il ne sert qu'une fois : après la création du premier compte, il n'ouvre plus rien.
code=${FIRST_RUN_CODE}
EOF
  )
  chmod 0600 "$(first_run_code_file)"
  unset FIRST_RUN_CODE
  ok "Code de première installation généré : $(first_run_code_file) (0600)"
fi

# Identifiants initiaux : un seul fichier 0600, jamais dans les journaux.
if [[ ! -f "${SECRETS_DIR}/initial-credentials.txt" ]]; then
  if [[ "$TEMPO_ADMIN_SETUP" == first-run ]]; then
    PROD_CREDENTIAL_LINES="prod.administrateur=à créer au premier lancement, dans le navigateur (assistant de Tempo)
prod.code_premiere_installation=voir $(first_run_code_file)"
  else
    PROD_CREDENTIAL_LINES="prod.administrateur=$(state_get adminEmail)
prod.administrateur.mot_de_passe=$(secret_value "$ENV_SECRETS" PROD_ADMIN_PASSWORD)"
  fi
  ( umask 077; cat >"${SECRETS_DIR}/initial-credentials.txt" <<EOF
# Identifiants initiaux Tempo — à changer à la première connexion.
# 0600. Ne pas committer, ne pas coller dans un journal ni un billet.
organisation=$(state_get organization)
${PROD_CREDENTIAL_LINES}
dev.administrateur_local=$(state_get devAdminLogin)
dev.administrateur_local.mot_de_passe=$(secret_value "$ENV_SECRETS" DEV_ADMIN_PASSWORD)
staging.administrateur=staging-admin@$(state_get organization).lan
staging.administrateur.mot_de_passe=$(secret_value "$ENV_SECRETS" STAGING_ADMIN_PASSWORD)
EOF
  )
  chmod 0600 "${SECRETS_DIR}/initial-credentials.txt"
  unset PROD_CREDENTIAL_LINES
  ok "Identifiants initiaux (prod, dev, staging) : ${SECRETS_DIR}/initial-credentials.txt (0600)"
else
  warn "Identifiants initiaux déjà présents : conservés tels quels."
fi

# ── 6. Construction de l'image ───────────────────────────────────────────────
RECORDED_IMAGE_ID="$(state_get release.imageId)"
if [[ "$RECORDED_IMAGE_ID" != null ]]; then
  IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$TEMPO_IMAGE" 2>/dev/null || true)"
  [[ "$IMAGE_ID" == "$RECORDED_IMAGE_ID" ]] || die "Image installée absente ou modifiée ; aucune reconstruction ni substitution implicite. Restaurez l'image ou utilisez la procédure de mise à jour."
  ok "Image installée vérifiée et réutilisée"
elif (( OFFLINE && ! OFFLINE_BUNDLE )); then
  die "L'image Tempo de cette instance n'a pas encore été chargée, et ce fichier d'installation porte une autre version : relancez le fichier d'installation d'origine (${PACK_VERSION})."
elif (( OFFLINE )); then
  # Aucune construction ni téléchargement : l'image a été construite quand le
  # paquet a été fabriqué, depuis ces mêmes sources, et elle est contrôlée contre
  # l'inventaire du paquet avant d'être adoptée par l'instance.
  info "Chargement des images embarquées (${DOCKER_ARCH}, aucun téléchargement)"
  offline_load_images "$TEMPO_IMAGE" "$PG_IMAGE" "$CADDY_IMAGE" "$SOURCE_SHA"
  IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$TEMPO_IMAGE")"
  [[ "$IMAGE_ID" =~ ^sha256:[a-f0-9]{64}$ ]] || die "Empreinte de l'image chargée invalide."
  state_release_set release.imageId "$IMAGE_ID"
  ok "Images chargées et empreinte de l'image Tempo enregistrée"
else
  info "Construction de l'image Tempo (${DOCKER_ARCH})"
  docker build --platform "linux/${DOCKER_ARCH}" --build-arg "NODE_BASE=${NODE_IMAGE}" \
    --tag "$TEMPO_IMAGE" --file "${TEMPO_PACK_DIR}/Dockerfile" "$BUILD_CONTEXT"
  IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$TEMPO_IMAGE")"
  [[ "$IMAGE_ID" =~ ^sha256:[a-f0-9]{64}$ ]] || die "Empreinte de l'image construite invalide."
  state_release_set release.imageId "$IMAGE_ID"
  ok "Image construite et empreinte enregistrée"
fi

# ── 7. Base de données ───────────────────────────────────────────────────────
info "Démarrage de PostgreSQL local (aucun port publié)"
compose up -d postgres
wait_healthy postgres 90 2
ok "PostgreSQL prêt"

# ── 8. Migrations, puis privilèges du rôle d'exécution ───────────────────────
info "Migrations (rôle opérateur)"
for env in prod dev staging; do
  operator_password="$(secret_value "$ENV_SECRETS" OPERATOR_PASSWORD)"
  compose_run_operator "tempo-${env}" \
    "postgresql://tempo_operator:${operator_password}@$(instance_db_host):5432/$(instance_db "$env")?schema=public" \
    'pnpm exec prisma migrate deploy' >/dev/null
  compose exec -T postgres psql -X -w -qAt -v ON_ERROR_STOP=1 \
    -U tempo_operator -d "$(instance_db "$env")" \
    -v operator_role=tempo_operator -v runtime_role="tempo_${env}" \
    -f - <"${TEMPO_PACK_DIR}/sql/runtime-grants.sql"
  ok "tempo_${env} migré, rôle applicatif borné à l'écriture de lignes"
done

# ── 9. Processus applicatifs ─────────────────────────────────────────────────
info "Démarrage des trois environnements"
compose up -d tempo-prod tempo-dev tempo-staging
for env in prod dev staging; do
  wait_healthy "tempo-${env}" 90 2
  ok "tempo-${env} sain"
done

# ── 10. Initialisation (services du produit, aucune donnée métier inventée) ──
info "Initialisation des organisations (prod, dev, staging)"
"${HERE}/tempo-bootstrap.sh" --state-dir "$TEMPO_STATE_DIR"

# ── 11. Autorité d'identité commune PROD ↔ DEV ───────────────────────────────
# Preuve PRÉALABLE À PUBLICATION : rôles, jetons, authentification réelle auprès
# de l'autorité et état des magasins. Le proxy n'existe pas encore, et ne doit
# pas exister ici : publier avant cette preuve exposerait la route interne.
"${HERE}/tempo-identity-setup.sh" --state-dir "$TEMPO_STATE_DIR"

# ── 12. Proxy local ──────────────────────────────────────────────────────────
info "Publication du proxy local sur ${TEMPO_LAN_BIND}:${TEMPO_HTTPS_PORT}"
# Le conteneur est créé sans être démarré : son volume reçoit le certificat du
# serveur — émis pour toutes les adresses de cette machine — avant que le proxy
# ne lise sa configuration.
compose up --no-start --no-deps proxy >/dev/null
proxy_apply full
[[ -z "$PROXY_APPLY_CHANGES" ]] || ok "$PROXY_APPLY_CHANGES"
compose up -d proxy
for _ in $(seq 1 30); do
  compose ps -q proxy >/dev/null 2>&1 && [[ -n "$(compose ps -q proxy)" ]] && break
  sleep 1
done
docker inspect --format '{{.State.Status}}' "$(compose ps -q proxy)" | grep -q '^running$' \
  || die "Le proxy n'est pas en cours d'exécution."

# Assertion APRÈS DÉMARRAGE DU PROXY : la route interne doit répondre 404 côté
# public. Elle est faite ici, et pas avant, parce qu'elle n'a de sens qu'une fois
# le proxy en service — et elle n'est pas facultative : sans elle, l'instance
# passerait à « pret » sans preuve de fermeture.
"${HERE}/tempo-identity-check.sh" --state-dir "$TEMPO_STATE_DIR" --phase post
"${HERE}/tempo-export-ca.sh" --state-dir "$TEMPO_STATE_DIR"

# ── 13. Vérification finale ──────────────────────────────────────────────────
"${HERE}/tempo-health.sh" --state-dir "$TEMPO_STATE_DIR"
state_set status pret
if [[ -f "${PACK_ROOT}/MANIFEST.json" ]]; then
  node "${HERE}/tempo-release.mjs" retain "$PACK_ROOT" "$TEMPO_STATE_DIR" >/dev/null
  node "${HERE}/tempo-release.mjs" select "$TEMPO_STATE_DIR" "$TEMPO_SOURCE_SHA" >/dev/null
fi
# Suivi des adresses : un petit service réémet le certificat quand une adresse
# du serveur change. Il tourne depuis le pack installé, donc après sa sélection.
WATCH_NOTE=""
if proxy_watch_supported; then
  if proxy_install_watch; then
    ok "Suivi automatique des adresses actif ($(proxy_watch_unit))"
  else
    warn "Le service de suivi des adresses n'a pas démarré (journalctl -u $(proxy_watch_unit))."
    WATCH_NOTE=1
  fi
elif [[ "$TEMPO_PROFILE" == standard ]]; then
  WATCH_NOTE=1
fi

# Première installation dans le navigateur : le code est montré ICI, une fois,
# à la personne qui installe — c'est elle qui doit le saisir. Il n'est rappelé que
# tant que l'assistant n'a pas abouti, et n'est jamais écrit dans le journal.
# Les commandes rendues désignent les outils INSTALLÉS avec l'instance dès
# qu'ils existent : le pack d'où tourne cet installateur peut être un dossier
# temporaire, supprimé à la sortie du lanceur en un fichier.
INSTALLED_TOOLS="${TEMPO_PACK_DIR}"
if [[ -d "${TEMPO_STATE_DIR}/current-package/deploy/linux/bin" ]]; then
  INSTALLED_TOOLS="${TEMPO_STATE_DIR}/current-package/deploy/linux"
fi
# Sur un Debian sans sudo, l'exploitant est root : les commandes s'écrivent nues.
AS_ROOT="sudo "
command -v sudo >/dev/null 2>&1 || AS_ROOT=""
# L'adresse donnée aux personnes est celle par laquelle un poste atteint Tempo
# AUJOURD'HUI : celle du PC hôte quand un relais existe, sinon celle du serveur.
BEST_HOST="$(proxy_best_host)"
ORIGIN="$(proxy_origin_of "$BEST_HOST")"
CERTIFICATE_PAGE="$(proxy_http_of "$BEST_HOST")/certificat"
OTHER_ORIGINS=""
while IFS= read -r other_host; do
  [[ -n "$other_host" && "$other_host" != "$BEST_HOST" ]] || continue
  OTHER_ORIGINS+="${OTHER_ORIGINS:+, }$(proxy_origin_of "$other_host")"
done < <(proxy_reachable_hosts)
ADDRESS_NOTE=""
if [[ -n "$OTHER_ORIGINS" ]]; then
  ADDRESS_NOTE="
  Tempo répond aussi par : ${OTHER_ORIGINS}
"
fi
if [[ -n "$WATCH_NOTE" ]]; then
  ADDRESS_NOTE+="
  Après un changement d'adresse de ce serveur, relancez :
      ${AS_ROOT}${INSTALLED_TOOLS}/bin/tempo-adresses.sh --state-dir ${TEMPO_STATE_DIR} --appliquer
"
fi
# Machine virtuelle derrière son hôte, sans relais : aucun poste du réseau ne
# l'atteint. Le dire ici vaut mieux qu'un lien qui n'ouvre rien.
VIRTUAL_GATEWAY="$(proxy_virtual_gateway probe)"
if [[ "$TEMPO_PROFILE" == standard && -n "$VIRTUAL_GATEWAY" && -z "$(proxy_relay_addresses)" ]]; then
  RELAY_FILE="tempo-installer-hors-ligne-….sh"
  [[ -z "${TEMPO_LAUNCHER_FILE:-}" ]] || RELAY_FILE="$(basename "$TEMPO_LAUNCHER_FILE")"
  ADDRESS_NOTE+="
  Ce serveur est une machine virtuelle derrière son hôte : l'adresse ${BEST_HOST}
  n'ouvre Tempo que depuis ce PC. Pour que les postes du réseau y accèdent,
  lancez aussi ce même fichier sur le PC hôte :
      sudo bash ${RELAY_FILE} --relais ${BEST_HOST}
  Ils passeront alors par l'adresse de ce PC ; le lien ci-dessus vaut avec elle.
  PC sous Windows ou macOS : passez plutôt la machine virtuelle en pont (bridge)
  dans son hyperviseur ; Tempo suivra sa nouvelle adresse.
"
fi
CREDENTIALS_LINE="Identifiants     ${SECRETS_DIR}/initial-credentials.txt (0600, à changer à la première connexion)"
# Ce qu'il reste à faire, et rien d'autre : c'est la DERNIÈRE chose affichée,
# pour qu'elle reste sous les yeux une fois l'installation terminée.
if [[ "$TEMPO_ADMIN_SETUP" == first-run ]]; then
  CREDENTIALS_LINE="Comptes DEV/STAGING ${SECRETS_DIR}/initial-credentials.txt (0600, comptes techniques)"
  if [[ "$(cat "$(first_run_state_file)" 2>/dev/null || true)" == pending ]]; then
    FIRST_RUN_CODE="$(secret_value "$(first_run_code_file)" code)"
    # Le code voyage après le « # » : cette partie de l'adresse reste dans le
    # navigateur, elle n'est ni envoyée au serveur ni écrite dans un journal.
    NEXT_STEP="  Pour créer votre compte, ouvrez ce lien depuis un poste du réseau local :

      ${ORIGIN}/premiere-installation#code=${FIRST_RUN_CODE}

  Ou ouvrez ${ORIGIN} et saisissez le code d'installation : ${FIRST_RUN_CODE}
  Le navigateur signale d'abord un certificat inconnu : c'est celui de ce
  serveur, acceptez-le. Pour ne plus voir cet avertissement, installez-le une
  fois sur chaque poste : ${CERTIFICATE_PAGE}
  Relire le code : ${AS_ROOT}cat $(first_run_code_file)"
    unset FIRST_RUN_CODE
  else
    NEXT_STEP="  Votre compte existe déjà : connectez-vous sur ${ORIGIN}"
  fi
else
  NEXT_STEP="  Connectez-vous sur ${ORIGIN}/login avec les identifiants initiaux de
  ${SECRETS_DIR}/initial-credentials.txt"
fi
# Le menu se lance depuis le pack INSTALLÉ : il s'ouvre aussitôt, sans relire le
# gros fichier d'installation, qui peut donc être supprimé du serveur.
if [[ -x "${TEMPO_STATE_DIR}/current-package/install-tempo.sh" || -z "${TEMPO_LAUNCHER_FILE:-}" ]]; then
  MANAGE_LINE="  Gérer ce serveur (santé, sauvegarde, certificat) : ${AS_ROOT}${TEMPO_STATE_DIR}/current-package/install-tempo.sh --menu"
else
  MANAGE_LINE="  Gérer ce serveur (santé, sauvegarde, certificat) : ${AS_ROOT}bash $(printf '%q' "$TEMPO_LAUNCHER_FILE") --menu"
fi
FINAL_NOTE=""
[[ -z "${TEMPO_FINAL_NOTE:-}" ]] || FINAL_NOTE="
${TEMPO_FINAL_NOTE}
"

# Le pack sélectionné fournit les calendriers et les services de production.
# Libérer notre verrou après les dernières écritures pour une échéance immédiate.
TASK_NOTE=""
if [[ "$TEMPO_PROFILE" == standard && -f "${PACK_ROOT}/MANIFEST.json" ]]; then
  cleanup_install
  "${INSTALLED_TOOLS}/bin/tempo-taches.sh" --state-dir "$TEMPO_STATE_DIR" --retablir
  TASK_NOTE="Tâches planifiées de production installées et vérifiées."
fi
if [[ "${TEMPO_QUIET:-0}" == "1" ]]; then
  cat <<EOF

Tempo est installé sur ce serveur.
${TASK_NOTE}

${NEXT_STEP}
${ADDRESS_NOTE}${FINAL_NOTE}
${MANAGE_LINE}
EOF
else
  cat <<EOF

Tempo est installé.

  Adresse LAN      ${ORIGIN}
  Environnements   prod (défaut), dev et staging via le sélecteur de la page de connexion
  Confiance client ${CERTIFICATE_PAGE} (page d'aide et certificat à installer sur les postes)
  ${CREDENTIALS_LINE}
  État d'instance  ${TEMPO_STATE_DIR}/instance.json
  Sauvegardes      ${INSTALLED_TOOLS}/bin/tempo-backup.sh --state-dir ${TEMPO_STATE_DIR}
  Journaux         docker compose --project-directory ${TEMPO_STATE_DIR} --env-file ${TEMPO_STATE_DIR}/compose.env \\
                     -f ${INSTALLED_TOOLS}/compose/docker-compose.yml logs -f

${TASK_NOTE}

${NEXT_STEP}
${ADDRESS_NOTE}
EOF
fi
