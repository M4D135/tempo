#!/usr/bin/env bash
# Fonctions partagées par les scripts d'exploitation du pack Linux.
# Sourceé par install-tempo.sh, tempo-backup.sh, tempo-restore.sh,
# tempo-update.sh, tempo-health.sh, tempo-identity-*.sh.
#
# Architecture : TOUT ce qui définit l'instance est lu depuis un seul fichier
# validé, <STATE_DIR>/instance.json. Un sous-ordre lancé seul (sauvegarde,
# restauration, mise à jour, santé) reconstruit donc exactement la même pile que
# l'installateur : mêmes noms, mêmes images, mêmes chemins.

set -Eeuo pipefail

# ── Locale ───────────────────────────────────────────────────────────────────
# Les outils du pack sont écrits et éprouvés sous C.UTF-8 : plages « [A-Z] »
# limitées à l'ASCII, tri par octets, point décimal, messages des commandes en
# anglais. La langue du serveur n'entre donc pas ici. Sur un système installé en
# français (fr_FR.UTF-8), grep fait entrer « É » dans [A-Z] : le contrôle des
# gabarits prenait un commentaire pour un jeton non résolu, et l'installation
# s'arrêtait. Debian et Ubuntu fournissent toujours C.UTF-8 ; ailleurs (poste de
# développement), l'environnement est laissé tel quel.
if [[ "$(LC_ALL=C.UTF-8 locale charmap 2>/dev/null || true)" == "UTF-8" ]]; then
  export LC_ALL=C.UTF-8
  unset LANGUAGE
fi

TEMPO_PACK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPO_COMPOSE_DIR="${TEMPO_PACK_DIR}/compose"
TEMPO_STATE_DIR="${TEMPO_STATE_DIR:-}"

# ── Journaux ─────────────────────────────────────────────────────────────────
# Règle : aucun mot de passe, jeton ou motif privé n'est jamais écrit ici.
info() { printf '\033[1;34m→\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✘\033[0m %s\n' "$*" >&2; exit 1; }
log()  { [[ -n "${TEMPO_INSTALL_LOG:-}" ]] && printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$TEMPO_INSTALL_LOG" || true; }

require_cmd() {
  local c
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "Commande manquante : ${c}"; done
}

tempo_systemd_available() { command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; }

# ── Node embarqué (installation hors ligne) ──────────────────────────────────
# Les outils du pack ont besoin de Node sur l'HÔTE (validateur d'état, manifestes).
# Sans Internet, apt ne peut pas l'amener : le paquet hors ligne en fournit un,
# celui de l'image applicative. Il est utilisé depuis le paquet pendant
# l'installation, puis depuis /opt/tempo-linux/runtime où l'installateur le
# dépose pour les opérations ultérieures (santé, sauvegarde, mise à jour).
# Quand ce Node embarqué existe, il passe DEVANT celui de la distribution : les
# outils du pack sont éprouvés avec lui, alors qu'un Node système peut être trop
# ancien pour eux. Rien n'est remplacé ni désinstallé sur l'hôte.
TEMPO_RUNTIME_DIR="/opt/tempo-linux/runtime"
tempo_runtime_path() {
  local candidate
  for candidate in "${TEMPO_OFFLINE_DIR:+${TEMPO_OFFLINE_DIR}/runtime/bin}" "${TEMPO_RUNTIME_DIR}/bin"; do
    if [[ -n "$candidate" && -x "${candidate}/node" ]]; then
      case ":${PATH}:" in
        *":${candidate}:"*) ;;
        *) PATH="${candidate}:${PATH}"; export PATH ;;
      esac
      return 0
    fi
  done
  return 0
}
tempo_runtime_path

# « su » sans tiret, sur Debian, garde le PATH de l'utilisateur : sans /usr/sbin,
# dpkg refuse d'installer quoi que ce soit (ldconfig, start-stop-daemon). Les
# dossiers d'administration sont ajoutés À LA FIN : rien n'est masqué.
tempo_admin_path() {
  local directory
  for directory in /usr/local/sbin /usr/sbin /sbin; do
    case ":${PATH}:" in
      *":${directory}:"*) ;;
      *) PATH="${PATH}:${directory}" ;;
    esac
  done
  export PATH
}
tempo_admin_path

# Ne change jamais les droits de la socket, les groupes ou un daemon sain.
# L'appelant fournit priv(), puis réexécute l'installation entière si le client
# courant ne peut joindre une socket locale pourtant accessible avec sudo.
ensure_docker_access() {
  local endpoint service_status
  TEMPO_DOCKER_REEXEC=0
  if [[ -n "${DOCKER_CONTEXT:-}" ]]; then
    endpoint="$(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}')" || die "Contexte Docker illisible."
  elif [[ -n "${DOCKER_HOST:-}" ]]; then
    endpoint="$DOCKER_HOST"
  else
    endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" || die "Contexte Docker illisible."
  fi
  case "$endpoint" in unix:///*) ;; *) die "Une instance Linux autonome exige un daemon Docker local sur socket Unix ; aucun contexte distant n'est modifié." ;; esac
  if docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then return 0; fi

  case "$endpoint" in
    unix:///var/run/docker.sock|unix:///run/docker.sock) ;;
    *) die "Le daemon Docker local configuré est inaccessible. Démarrez son service utilisateur ; aucune bascule implicite vers un autre daemon n'est permise." ;;
  esac
  if tempo_systemd_available; then
    service_status="$(systemctl is-active docker.service 2>/dev/null || true)"
    case "$service_status" in
      active) ;; # Une erreur de droits n'autorise pas à redémarrer Docker.
      inactive|failed)
        info "Docker est arrêté : démarrage du service existant"
        priv systemctl start docker.service || die "Démarrage du service Docker impossible."
        ;;
      activating|deactivating) die "Docker change actuellement d'état ; réessayez une fois cette opération terminée." ;;
      *) die "Service Docker systemd absent ou état non vérifiable ; aucun service n'est créé ou redémarré." ;;
    esac
  fi
  if docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then return 0; fi
  [[ "$(id -u)" != 0 ]] || die "Le daemon Docker local reste inaccessible ; vérifiez son service et sa socket."
  if ! priv docker --host "$endpoint" info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
    die "Docker reste inaccessible, y compris avec sudo. Vérifiez le service et l'autorisation sudo ; aucune permission de socket n'a été modifiée."
  fi
  TEMPO_DOCKER_ENDPOINT="$endpoint"
  TEMPO_DOCKER_REEXEC=1
}

# ── Validation des entrées ───────────────────────────────────────────────────
# Une valeur d'exploitant entre dans des fichiers Compose, Caddy et du SQL : elle
# est validée avant d'être écrite, jamais interpolée à l'aveugle.
validate_state_directory() {
  local value="$1" resolved
  [[ "$value" == /* ]] || die "Le répertoire d'état doit être un chemin absolu."
  case "/${value#/}/" in
    */../*) die "Le répertoire d'état ne doit pas contenir de remontée '..' : utilisez son chemin absolu direct." ;;
  esac
  if [[ -d "$value" ]]; then
    [[ ! "$value" -ef / ]] || die "Le répertoire d'état ne peut pas être la racine /, ni un alias de celle-ci."
    resolved="$(cd -- "$value" && pwd -P)" || die "Le répertoire d'état est inaccessible."
    [[ "$resolved" != / ]] || die "Le répertoire d'état ne peut pas être la racine /, ni un alias de celle-ci."
  elif [[ -e "$value" || -L "$value" ]]; then
    die "Le répertoire d'état doit être un dossier accessible, pas un fichier ou un lien rompu."
  fi
}

validate_hostname() {
  local v="$1"
  [[ "$v" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$ ]] || die "Nom d'hôte invalide : ${v}"
}

validate_ipv4() {
  local v="$1" octet
  IFS='.' read -r -a octets <<<"$v"
  [[ ${#octets[@]} -eq 4 ]] || die "Adresse IPv4 invalide : ${v}"
  for octet in "${octets[@]}"; do
    [[ "$octet" =~ ^[0-9]{1,3}$ ]] && (( octet >= 0 && octet <= 255 )) || die "Adresse IPv4 invalide : ${v}"
  done
}

validate_bind() {
  local v="$1"
  case "$v" in
    0.0.0.0|127.0.0.1|localhost) return 0 ;;
  esac
  validate_ipv4 "$v"
}

validate_port() {
  local v="$1" label="$2"
  [[ "$v" =~ ^[0-9]{1,5}$ ]] && (( v >= 1 && v <= 65535 )) || die "${label} invalide : ${v}"
}

validate_slug() {
  local v="$1" label="$2"
  [[ "$v" =~ ^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$ ]] || die "${label} invalide : ${v} (lettres minuscules, chiffres et tirets, 3 à 64 caractères)."
}

validate_email() {
  local v="$1"
  [[ "$v" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "Courriel invalide : ${v}"
}

validate_sha() {
  local v="$1"
  [[ "$v" =~ ^[0-9a-f]{40}$ ]] || die "SHA de commit invalide : ${v}"
}

validate_digest_ref() {
  local v="$1" label="$2"
  [[ "$v" =~ ^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$ ]] || die "${label} doit être une référence épinglée « image@sha256:<64 hex> » : ${v}"
}

# ── Verrou d'images ──────────────────────────────────────────────────────────
lock_ref() { # lock_ref SECTION -> image@sha256:...
  local section="$1" value
  value="$(awk -v s="[$section]" '
    $0==s {inside=1; next}
    /^\[/ {inside=0}
    inside && index($0,"ref=")==1 {print substr($0,5); exit}
  ' "${TEMPO_PACK_DIR}/images.lock")"
  [[ -n "$value" ]] || die "deploy/linux/images.lock : section [${section}] absente ou sans « ref= »."
  validate_digest_ref "$value" "images.lock [${section}]"
  printf '%s' "$value"
}

# ── Images tierces chargées hors ligne ───────────────────────────────────────
# PostgreSQL et Caddy sont épinglés par empreinte de registre
# (« nom:tag@sha256:… »). Docker n'enregistre une telle référence qu'à un
# « pull » : après un « docker load » depuis le paquet hors ligne, elle peut ne
# pas se résoudre localement, et Compose tenterait alors un téléchargement
# impossible. Le chargement pose donc une étiquette LOCALE dérivée de la MÊME
# empreinte épinglée, et c'est elle que Docker reçoit. L'état d'instance, lui,
# garde la référence épinglée : rien de ce qui compare les releases ne change.
offline_alias_ref() { # offline_alias_ref nom:tag@sha256:HEX -> tempo-pinned/nom:HEX
  local pinned="$1" name digest
  validate_digest_ref "$pinned" "référence d'image"
  name="${pinned%%@*}"
  name="${name%%:*}"
  digest="${pinned##*@sha256:}"
  printf 'tempo-pinned/%s:%s' "${name//\//-}" "$digest"
}

offline_images_marker() { printf '%s/offline-images' "$TEMPO_STATE_DIR"; }

# Référence réellement passée à Docker pour une image de l'instance. Seules les
# références épinglées d'une instance installée hors ligne sont traduites ;
# l'étiquette locale de l'image applicative est rendue telle quelle.
runtime_image_ref() { # runtime_image_ref RÉFÉRENCE
  if [[ "$1" == *@sha256:* && -n "${TEMPO_STATE_DIR:-}" && -f "$(offline_images_marker)" ]]; then
    offline_alias_ref "$1"
  else
    printf '%s' "$1"
  fi
}

# ── État d'instance ──────────────────────────────────────────────────────────
# Écrit une seule fois, relu et validé par chaque commande. Une réinstallation ne
# peut ni changer l'adresse LAN, ni faire pivoter un préfixe de volume, ni
# substituer une image : ces valeurs sont figées avec l'instance.
state_file() { printf '%s/instance.json' "$TEMPO_STATE_DIR"; }

state_load() {
  local target
  target="$(state_file)"
  [[ -f "$target" ]] || die "Aucune instance dans ${TEMPO_STATE_DIR} : passez le bon --state-dir, ou installez d'abord."
  node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" validate "$target" >/dev/null \
    || die "État d'instance invalide ou incomplet : ${target}"
}

state_get() { # state_get CHAMP
  local target value
  target="$(state_file)"
  [[ -f "$target" ]] || die "Aucune instance dans ${TEMPO_STATE_DIR}."
  value="$(node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" get "$target" "$1")" \
    || die "Lecture de l'état d'instance impossible (champ ${1})."
  [[ -n "$value" ]] || die "Champ ${1} vide dans l'état d'instance."
  printf '%s' "$value"
}

state_set() { # state_set CHAMP VALEUR  (réservé au champ d'avancement « status »)
  local target
  target="$(state_file)"
  node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" set "$target" "$1" "$2"
}

state_release_set() { # state_release_set release.CHAMP VALEUR
  local target
  target="$(state_file)"
  node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" release-set "$target" "$1" "$2" >/dev/null
}

state_release_replace() { node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" release-replace "$(state_file)" "$1"; }

instance_env_check() { case "$1" in prod|dev|staging) ;; *) die "Environnement invalide." ;; esac; }
instance_db() { instance_env_check "$1"; printf 'tempo_%s' "$1"; [[ "${TEMPO_PROFILE:-standard}" != disposable-test ]] || printf '_test'; }
instance_service() { instance_env_check "$1"; printf 'tempo-%s' "$1"; }
instance_runtime_env() { instance_env_check "$1"; if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then printf dev; else printf '%s' "$1"; fi; }
instance_db_host() { if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then printf 127.0.0.1; else printf postgres; fi; }
instance_app_port() { instance_env_check "$1"; if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then case "$1" in prod) printf 3010 ;; dev) printf 3011 ;; staging) printf 3012 ;; esac; else printf 3000; fi; }
instance_volume() { case "$1" in pgdata|uploads_prod|uploads_dev|uploads_staging|caddy_data|caddy_config) printf '%s_%s' "$TEMPO_VOLUME_PREFIX" "$1" ;; *) die "Volume inconnu." ;; esac; }
instance_upstream() { if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then printf '127.0.0.1:%s' "$(instance_app_port "$1")"; else printf '%s:3000' "$(instance_service "$1")"; fi; }
instance_proxy_ip() {
  if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then printf 127.0.0.1; return; fi
  compose exec -T tempo-dev node -e 'require("node:dns").lookup("proxy", {family:4}, (e,a)=>{if(e)process.exit(1);process.stdout.write(a)})'
}
state_write_compose_env() {
  local temporary="${TEMPO_STATE_DIR}/.compose.env.$$" key
  ( umask 077
    for key in TEMPO_PROJECT_NAME TEMPO_CONTAINER_PREFIX TEMPO_NETWORK_NAME TEMPO_VOLUME_PREFIX TEMPO_IMAGE TEMPO_PG_IMAGE TEMPO_CADDY_IMAGE TEMPO_LAN_BIND TEMPO_HTTPS_PORT TEMPO_HTTP_PORT TEMPO_INSTANCE_ID; do
      printf '%s=%s\n' "$key" "${!key}"
    done >"$temporary"
  )
  mv -f -- "$temporary" "${TEMPO_STATE_DIR}/compose.env"
}

# Exporte les variables que Compose et les scripts partagent. L'image et la
# version viennent de la « release » (mutable), les noms et adresses de
# l'identité (figée) : une mise à jour ne peut donc pas déplacer les volumes.
state_export() {
  TEMPO_PROFILE="$(state_get profile)"
  TEMPO_ADMIN_SETUP="$(state_get adminSetup)"
  TEMPO_PROJECT_NAME="$(state_get project)"
  TEMPO_CONTAINER_PREFIX="$(state_get containerPrefix)"
  TEMPO_NETWORK_NAME="$(state_get network)"
  TEMPO_VOLUME_PREFIX="$(state_get volumePrefix)"
  TEMPO_IMAGE="$(state_get release.image)"
  TEMPO_PG_IMAGE="$(state_get release.postgresImage)"
  TEMPO_CADDY_IMAGE="$(state_get release.caddyImage)"
  TEMPO_LAN_BIND="$(state_get lanBind)"
  TEMPO_HTTPS_PORT="$(state_get httpsPort)"
  TEMPO_HTTP_PORT="$(state_get httpPort)"
  TEMPO_LAN_HOST="$(state_get lanHost)"
  TEMPO_INSTANCE_ID="$(state_get instanceId)"
  TEMPO_SOURCE_SHA="$(state_get release.sourceSha)"
  TEMPO_PACK_VERSION="$(state_get release.version)"
  export TEMPO_PROJECT_NAME TEMPO_CONTAINER_PREFIX TEMPO_NETWORK_NAME TEMPO_VOLUME_PREFIX
  export TEMPO_IMAGE TEMPO_PG_IMAGE TEMPO_CADDY_IMAGE
  export TEMPO_LAN_BIND TEMPO_HTTPS_PORT TEMPO_HTTP_PORT TEMPO_LAN_HOST
  export TEMPO_SOURCE_SHA TEMPO_PACK_VERSION TEMPO_PROFILE TEMPO_INSTANCE_ID TEMPO_ADMIN_SETUP
}

# ── Arborescence d'instance ───────────────────────────────────────────────────
# Deux modes, et ce n'est pas une question de goût :
#
#   0700  tout ce qui reste sur l'hôte (état, secrets, lots de sauvegarde,
#         reçus). Les fichiers « env_* » sont lus par le CLI Docker sur l'hôte,
#         pas par le conteneur : ils n'ont pas besoin d'être lisibles par un UID
#         distant.
#   0755  les répertoires MONTÉS dans un conteneur (initdb, initdb-test, caddy).
#         PostgreSQL tourne en UID 999 et Caddy en utilisateur non privilégié :
#         un 0700 créé par l'utilisateur SSH de l'hôte leur est traversable-
#         ment interdit, et l'initialisation de la base échoue en
#         « Permission denied ». Le mode est porté par le RÉPERTOIRE, pas
#         seulement par le fichier monté.
#
# Fonction unique : l'installateur et la suite de tests appellent le MÊME code.
create_instance_layout() { # create_instance_layout RÉPERTOIRE_ÉTAT
  local root="$1"
  [[ -n "$root" ]] || die "create_instance_layout : répertoire d'état manquant."
  install -d -m 0700 "$root" "$root/secrets" "$root/backups" "$root/receipts"
  install -d -m 0755 "$root/caddy" "$root/initdb" "$root/initdb-test"
  # Un répertoire déjà existant avec un mode trop strict doit être corrigé :
  # sinon une installation antérieure en 0700 casse la base à la relance.
  local mounted
  for mounted in caddy initdb initdb-test; do
    chmod 0755 "${root}/${mounted}"
  done
}

# ── Compose ──────────────────────────────────────────────────────────────────
# Le répertoire de projet est celui de l'INSTANCE : les « ./ » du fichier
# docker-compose.yml (secrets, initdb, Caddyfile) s'y résolvent.
compose() {
  local compose_file=docker-compose.yml
  if [[ "${TEMPO_PROFILE:-standard}" == disposable-test ]]; then
    [[ "$TEMPO_STATE_DIR" == /*_test && -f "$TEMPO_STATE_DIR/.disposable-test" && "$(cat "$TEMPO_STATE_DIR/.disposable-test")" == "$TEMPO_INSTANCE_ID" ]] || die "Marqueur et chemin de l'instance jetable invalides."
    compose_file=docker-compose.disposable.yml
  fi
  local -a base=(--project-directory "$TEMPO_STATE_DIR" --env-file "${TEMPO_STATE_DIR}/compose.env" -f "${TEMPO_COMPOSE_DIR}/${compose_file}")
  if [[ -f "$(offline_images_marker)" ]]; then
    # L'environnement du processus prime sur « --env-file » : c'est ici, et ici
    # seulement, que les références épinglées deviennent les étiquettes locales
    # d'une instance installée hors ligne (voir runtime_image_ref).
    local pg_image caddy_image
    pg_image="$(runtime_image_ref "$TEMPO_PG_IMAGE")"
    caddy_image="$(runtime_image_ref "$TEMPO_CADDY_IMAGE")"
    TEMPO_PG_IMAGE="$pg_image" TEMPO_CADDY_IMAGE="$caddy_image" docker compose "${base[@]}" "$@"
    return
  fi
  docker compose "${base[@]}" "$@"
}

# Exécute une commande d'exploitation dans un conteneur applicatif avec une URL
# de base transmise par l'ENVIRONNEMENT. Une URL de base contient le mot de
# passe : placée dans la ligne de commande, elle devient lisible par « ps », par
# l'historique du shell et par les journaux d'audit de l'hôte. Ici elle n'apparaît
# nulle part — seul le NOM de la variable est transmis à Compose.
compose_run_operator() { # compose_run_operator SERVICE URL COMMANDE
  local service="$1" url="$2" command="$3"
  (
    export DATABASE_URL="$url"
    compose run --rm --no-deps -e DATABASE_URL --entrypoint sh "$service" -c "$command"
  )
}

# Copie un fichier privé DANS un conteneur en le faisant écrire par l'utilisateur
# même du conteneur. « docker compose cp » produit un fichier appartenant à root,
# illisible par l'UID non privilégié qui doit le lire (1001 applicatif, 999
# PostgreSQL).
copy_into_container() { # copy_into_container FICHIER_HOTE SERVICE CHEMIN_CONTENEUR
  local host_file="$1" service="$2" target="$3"
  compose exec -T "$service" sh -c "umask 077; install -m 600 /dev/stdin '$target'" <"$host_file"
}

# Supprime un fichier privé déposé dans un conteneur, y compris sur chemin
# d'erreur : appelé depuis une trappe.
remove_from_container() { # remove_from_container SERVICE CHEMIN...
  local service="$1"; shift
  local path
  for path in "$@"; do
    compose exec -T "$service" sh -c "rm -f -- '$path'" >/dev/null 2>&1 || true
  done
}

# Sonde d'état fiable : « docker compose ps » affiche « unhealthy » qui contient
# « healthy » ; une recherche textuelle simple accepterait donc un conteneur malade.
container_of() { # container_of SERVICE -> nom du conteneur
  compose ps -q "$1" 2>/dev/null | head -n1
}

health_of() { # health_of SERVICE -> healthy|unhealthy|starting|none|absent
  local id status
  id="$(container_of "$1")"
  [[ -n "$id" ]] || { printf 'absent'; return 0; }
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || printf absent)"
  printf '%s' "$status"
}

wait_healthy() { # wait_healthy SERVICE [RETRIES] [DORMANCE]
  local service="$1" retries="${2:-60}" sleep_s="${3:-2}" attempt=0 status
  while (( attempt < retries )); do
    status="$(health_of "$service")"
    [[ "$status" == "healthy" ]] && return 0
    [[ "$status" == "unhealthy" ]] && die "Le conteneur ${service} est unhealthy."
    sleep "$sleep_s"
    attempt=$(( attempt + 1 ))
  done
  die "Le conteneur ${service} n'atteint pas l'état sain après $(( retries * sleep_s )) s."
}

# ── Secrets ──────────────────────────────────────────────────────────────────
sha256_of() { sha256sum "$1" | awk '{print $1}'; }

verify_sha256_file() {
  local dir="$1" list="$2"
  [[ -f "${dir}/${list}" ]] || die "Fichier d'empreintes absent : ${dir}/${list}"
  ( cd "$dir" && sha256sum --check --strict "$list" ) >/dev/null 2>&1 \
    || die "Contrôle d'intégrité des fichiers du pack échoué (${list})."
}

generate_secret() { # [OCTETS] -> jeton sans caractère de ponctuation
  openssl rand -hex "${1:-32}"
}

write_once() { # write_once CHEMIN CONTENU [MODE]
  local target="$1" content="$2" mode="${3:-0600}"
  if [[ -e "$target" ]]; then
    warn "Fichier existant conservé (non réécrit) : ${target}"
    return 0
  fi
  install -d -m 0700 "$(dirname "$target")"
  ( umask 077; printf '%s\n' "$content" >"$target" )
  chmod "$mode" "$target"
  ok "Créé : ${target}"
}

# Code de première installation : 8 symboles d'un alphabet sans caractères
# ambigus, en deux groupes de quatre — assez court pour être recopié à la main
# depuis la console d'un serveur. Il ne se devine pas pour autant : il ne se
# vérifie qu'en ligne, auprès de l'application, qui borne les tentatives par
# adresse (31^8, soit environ 850 milliards de codes). L'alphabet et la
# normalisation sont un CONTRAT partagé avec l'application
# (src/lib/setup-code.ts) : elle compare l'empreinte SHA-256 du code normalisé,
# calculée ici par setup_code_hash. Les codes de 16 symboles des installations
# antérieures restent acceptés.
generate_setup_code() {
  local alphabet='ABCDEFGHJKMNPQRSTUVWXYZ23456789' raw
  raw="$(head -c 2048 /dev/urandom | LC_ALL=C tr -dc "$alphabet")"
  (( ${#raw} >= 8 )) || die "Génération du code de première installation impossible."
  printf '%s-%s' "${raw:0:4}" "${raw:4:4}"
}

setup_code_hash() { # setup_code_hash CODE -> SHA-256 hexadécimal du code normalisé
  local normalized
  normalized="$(printf '%s' "$1" | LC_ALL=C tr -dc 'A-Za-z0-9' | LC_ALL=C tr 'a-z' 'A-Z')"
  [[ "$normalized" =~ ^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8})?$ ]] || die "Code de première installation mal formé."
  printf '%s' "$normalized" | sha256sum | awk '{print $1}'
}

first_run_code_file() { printf '%s/secrets/first-run-code.txt' "$TEMPO_STATE_DIR"; }
# État de l'assistant relevé à la dernière installation ou relance :
# « pending » tant que le premier compte n'est pas créé, « completed » ensuite.
first_run_state_file() { printf '%s/first-run-state' "$TEMPO_STATE_DIR"; }

# Lit une valeur de secret DÉJÀ enregistrée. Une valeur absente ou corrompue est
# une erreur : elle ne déclenche jamais une régénération silencieuse, qui
# casserait sessions, jetons d'autorité et pièces jointes chiffrées.
secret_value() { # secret_value FICHIER CLE
  local file="$1" key="$2" value
  [[ -f "$file" ]] || die "Fichier de secrets absent : ${file}"
  value="$(sed -n "s/^${key}=//p" "$file" | tail -n1)"
  [[ -n "$value" ]] || die "Secret ${key} absent de ${file}. Régénérer un secret en place casserait l'instance : réinstallez sur une instance neuve."
  printf '%s' "$value"
}

# ── Confirmation explicite ───────────────────────────────────────────────────
confirm_explicit() { # confirm_explicit "libellé" [MOT]
  local prompt="$1" token="${2:-OUI}" answer
  [[ -t 0 ]] || die "Confirmation interactive requise : ${prompt} (saisissez ${token})."
  read -r -p "${prompt} — tapez ${token} pour confirmer : " answer
  [[ "$answer" == "$token" ]] || die "Confirmation absente : opération annulée."
}

# ── Nettoyage borné ──────────────────────────────────────────────────────────
# Un script ne supprime QUE ce qu'il a créé et identifié. Jamais de nettoyage
# global de l'hôte, jamais de prune, jamais un volume dont il n'est pas sûr.
owned_remove() { # owned_remove CHEMIN  (sous STATE_DIR uniquement)
  local target="$1"
  case "$target" in
    "${TEMPO_STATE_DIR}"/*) rm -rf -- "$target" ;;
    *) die "Suppression refusée hors du répertoire de l'instance : ${target}" ;;
  esac
}
