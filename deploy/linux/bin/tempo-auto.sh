#!/usr/bin/env bash
# tempo-auto.sh — installe, reprend ou met à jour Tempo SANS AUCUNE QUESTION.
#
# C'est ce que fait le fichier d'installation hors ligne lancé sans option :
# « sudo bash installer-tempo.sh », et rien d'autre.
#
#   aucune instance       installation neuve : Tempo répond par toute adresse du
#                         serveur, les ports sont 443 et 80, et le premier compte
#                         se crée dans Tempo, au premier lancement ;
#   même version          reprise : rien n'est réinitialisé ni régénéré ;
#   fichier plus récent   mise à jour, précédée de sa sauvegarde et de sa
#                         restauration de contrôle.
#
# Rien n'est demandé, mais tout reste réglable pour qui en a besoin :
#   --state-dir DIR     répertoire d'état (défaut /var/lib/tempo-linux)
#   --lan-host HÔTE     adresse ou nom donné aux postes (défaut : adresse détectée) ;
#                       sur un serveur déjà installé, l'ajoute à ceux que le
#                       certificat couvre (adresse du PC hôte, nom DNS)
#   --https-port N      port HTTPS publié (défaut 443)
#   --http-port N       port HTTP de redirection (défaut 80)
#   --help              affiche cette aide
#
# Le menu complet (santé, accès, sauvegarde, certificat) reste disponible avec
# l'option --menu du même fichier.
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"
# shellcheck source=../lib/auto.sh
source "${HERE}/../lib/auto.sh"

AUTO_STATE_DIR="/var/lib/tempo-linux"
AUTO_LAN_HOST=""
AUTO_HTTPS_PORT="443"
AUTO_HTTP_PORT="80"
AUTO_PACK_ROOT="${TEMPO_PACK_ROOT:-$(cd "${HERE}/../../.." && pwd)}"

auto_usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while (( $# )); do
  case "$1" in
    --auto) : ;;
    --pack-root) AUTO_PACK_ROOT="${2:?}"; shift ;;
    --state-dir) AUTO_STATE_DIR="${2:?}"; shift ;;
    --lan-host) AUTO_LAN_HOST="${2:?}"; shift ;;
    --https-port) AUTO_HTTPS_PORT="${2:?}"; shift ;;
    --http-port) AUTO_HTTP_PORT="${2:?}"; shift ;;
    --help|-h) auto_usage ;;
    *) die "Option inconnue : $1. Sans option, Tempo s'installe sans rien demander ; --menu ouvre le menu complet, --help liste les réglages." ;;
  esac
  shift
done

# Sortie sobre : les étapes, pas les barres de progression de Compose ni les
# tableaux de conteneurs. Les erreurs, elles, restent entières.
export TEMPO_QUIET=1
export COMPOSE_PROGRESS=quiet

auto_state() { # auto_state CHAMP -> valeur de l'état d'instance
  node "${HERE}/tempo-state.mjs" get "${AUTO_STATE_DIR}/instance.json" "$1"
}

# ── Installation neuve ────────────────────────────────────────────────────────
auto_install() {
  local host="$AUTO_LAN_HOST"
  if [[ -z "$host" ]]; then
    host="$(auto_detect_ipv4)" || host=""
    [[ -n "$host" ]] || die "Aucune adresse IPv4 n'a été trouvée sur ce serveur. Donnez-lui une adresse fixe sur le réseau local, puis relancez ; ou indiquez-la vous-même avec --lan-host 192.168.1.50."
  fi
  auto_validate_host "$host"
  validate_port "$AUTO_HTTPS_PORT" "Port HTTPS"
  validate_port "$AUTO_HTTP_PORT" "Port HTTP"
  [[ "$AUTO_HTTPS_PORT" != "$AUTO_HTTP_PORT" ]] || die "Les ports HTTP et HTTPS doivent être distincts."
  auto_check_port "$AUTO_HTTPS_PORT" --https-port 8443
  auto_check_port "$AUTO_HTTP_PORT" --http-port 8080
  auto_check_resources "$(auto_free_mb /var/lib/docker || true)" "$(auto_memory_mb || true)"
  if [[ -z "$AUTO_LAN_HOST" ]] && auto_address_is_dynamic "$host"; then
    export TEMPO_FINAL_NOTE="  À savoir : l'adresse ${host} a été attribuée automatiquement à ce serveur (DHCP).
  Si elle change, Tempo répond aussitôt par la nouvelle et son certificat suit ;
  il reste à la donner aux personnes. Pour qu'elle ne change pas, réservez-la
  dans votre routeur ou fixez-la sur le serveur."
  fi
  info "Installation de Tempo sur ce serveur, à l'adresse ${host} — aucune question ne sera posée"
  exec bash "${HERE}/install-tempo.sh" --non-interactive \
    --pack-root "$AUTO_PACK_ROOT" --state-dir "$AUTO_STATE_DIR" \
    --lan-host "$host" --lan-bind 0.0.0.0 \
    --https-port "$AUTO_HTTPS_PORT" --http-port "$AUTO_HTTP_PORT" \
    --first-run-setup
}

# ── Mise à jour ───────────────────────────────────────────────────────────────
# Confiée à l'outil de mise à jour DE L'INSTANCE INSTALLÉE, par son chemin réel,
# comme il l'exige lui-même. Il sauvegarde, vérifie réellement la restauration,
# puis seulement met à jour ; un fichier plus ancien que l'instance est refusé.
auto_update() { # auto_update VERSION_INSTALLÉE VERSION_DU_FICHIER
  local from="$1" to="$2" status installed updater
  [[ -n "${TEMPO_OFFLINE_DIR:-}" ]] \
    || die "Tempo ${from} est installé ici et ce pack porte la version ${to}. Mettez à jour avec tempo-update.sh et le nouveau pack (guide d'exploitation)."
  [[ "${to:6:16}" > "${from:6:16}" ]] \
    || die "Ce fichier (${to}) est plus ancien que la version installée (${from}) : rien n'est modifié."
  status="$(auto_state status)"
  [[ "$status" == "pret" ]] \
    || die "L'instance installée (${from}) n'est pas prête (état « ${status} ») : terminez d'abord son installation en relançant SON fichier d'installation, puis relancez celui-ci pour la mettre à jour. Si cette installation n'a jamais abouti et ne contient aucune donnée, vous pouvez aussi repartir de zéro : supprimez ${AUTO_STATE_DIR}, puis relancez ce fichier."
  installed="$(readlink -f "${AUTO_STATE_DIR}/current-package" 2>/dev/null || true)"
  updater="${installed}/deploy/linux/bin/tempo-update.sh"
  [[ -n "$installed" && -f "$updater" ]] \
    || die "Les outils de l'instance installée sont introuvables dans ${AUTO_STATE_DIR}/current-package."
  grep -q -- '--offline-dir' "$updater" \
    || die "L'instance installée (${from}) ne sait pas se mettre à jour depuis un fichier hors ligne. Suivez la procédure de mise à jour du guide d'exploitation."
  info "Mise à jour de Tempo : ${from} → ${to}, précédée d'une sauvegarde et d'une restauration de contrôle"
  bash "$updater" --state-dir "$AUTO_STATE_DIR" --package "$AUTO_PACK_ROOT" --offline-dir "$TEMPO_OFFLINE_DIR"
  # Un ancien outil de mise à jour ne gère pas les minuteurs. Le nouveau pack
  # prend alors le relais, une fois la mise à jour terminée et le verrou libéré.
  if [[ ! -f "${installed}/deploy/linux/bin/tempo-taches.sh" && "$(auto_state profile)" == standard ]]; then
    bash "${HERE}/tempo-taches.sh" --state-dir "$AUTO_STATE_DIR" --retablir
  fi
  printf '\nTempo est à jour (%s).\n' "$to"
  # Les outils d'une version antérieure ne connaissent pas le proxy « toute
  # adresse » : la conversion — ou la simple remise à niveau du certificat et du
  # suivi — se fait ici, une fois l'instance à jour et saine.
  auto_addresses
  local as_root="sudo "
  command -v sudo >/dev/null 2>&1 || as_root=""
  printf '\n  Gérer ce serveur (santé, sauvegarde, certificat) : %s%s/current-package/install-tempo.sh --menu\n' "$as_root" "$AUTO_STATE_DIR"
}

# Proxy, certificat et suivi d'aplomb ; avec --lan-host, l'adresse ou le nom
# donné rejoint ceux que le certificat couvre.
auto_addresses() {
  local -a declare_args=()
  [[ -z "$AUTO_LAN_HOST" ]] || declare_args=(--ajouter "$AUTO_LAN_HOST")
  bash "${HERE}/tempo-adresses.sh" --state-dir "$AUTO_STATE_DIR" --appliquer ${declare_args[@]+"${declare_args[@]}"}
}

# ── Instance déjà présente : reprise, ou mise à jour ─────────────────────────
auto_existing() {
  local installed_version pack_version=""
  installed_version="$(auto_state release.version)" \
    || die "État d'instance illisible dans ${AUTO_STATE_DIR} : rien n'est modifié."
  if [[ -f "${AUTO_PACK_ROOT}/MANIFEST.json" ]]; then
    pack_version="$(node "${HERE}/tempo-release.mjs" get "$AUTO_PACK_ROOT" version)" \
      || die "Pack illisible ou altéré : contrôle d'intégrité refusé."
  fi
  if [[ -n "$AUTO_LAN_HOST" ]]; then
    auto_validate_host "$AUTO_LAN_HOST"
  fi
  if [[ -z "$pack_version" || "$installed_version" == "$pack_version" ]]; then
    info "Tempo ${installed_version} est déjà installé sur ce serveur : reprise, rien n'est réinitialisé"
    if [[ -z "$AUTO_LAN_HOST" ]]; then
      exec bash "${HERE}/install-tempo.sh" --non-interactive --pack-root "$AUTO_PACK_ROOT" --state-dir "$AUTO_STATE_DIR"
    fi
    # Reprise, puis ajout de l'adresse donnée : l'instance doit être prête avant.
    bash "${HERE}/install-tempo.sh" --non-interactive --pack-root "$AUTO_PACK_ROOT" --state-dir "$AUTO_STATE_DIR"
    auto_addresses
    return 0
  fi
  auto_update "$installed_version" "$pack_version"
}

[[ "${EUID}" -eq 0 ]] \
  || die "Droits d'administration requis : relancez avec sudo (l'installation écrit dans ${AUTO_STATE_DIR} et installe Docker)."
validate_state_directory "$AUTO_STATE_DIR"

if [[ -f "${AUTO_STATE_DIR}/instance.json" ]]; then
  auto_existing
else
  auto_install
fi
