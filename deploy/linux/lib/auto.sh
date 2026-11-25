#!/usr/bin/env bash
# auto.sh — détections de l'installation sans question (bin/tempo-auto.sh).
#
# Chargé après lib/common.sh. Lecture seule : ces fonctions regardent l'hôte,
# elles ne le modifient pas. Elles vivent ici pour être jouées telles quelles
# par les essais, avec de fausses commandes « ip » et « ss ».

# ── Détection de l'adresse du serveur ─────────────────────────────────────────
# Lecture seule, rien n'est inventé : d'abord l'adresse par laquelle le serveur
# sort vers son réseau (route par défaut), sinon — un serveur sans passerelle
# existe — la première adresse IPv4 d'une vraie interface. Les ponts de Docker
# et de virtualisation ne sont jamais retenus : ce ne sont pas des adresses du LAN.
auto_detect_ipv4() {
  local candidate="" interface address
  command -v ip >/dev/null 2>&1 || return 1
  candidate="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)" || candidate=""
  if [[ "$candidate" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && "$candidate" != 127.* ]]; then
    printf '%s' "$candidate"
    return 0
  fi
  while read -r interface address; do
    case "$interface" in
      lo|docker*|br-*|veth*|virbr*|cni*|flannel*|tailscale*|wg*|zt*) continue ;;
    esac
    address="${address%%/*}"
    case "$address" in 127.*|169.254.*|'') continue ;; esac
    printf '%s' "$address"
    return 0
  done < <(ip -4 -o addr show scope global 2>/dev/null | awk '{print $2, $4}')
  return 1
}

# Une adresse reçue d'un serveur DHCP peut changer : Tempo, lui, garde celle de
# son installation. La question n'est pas posée, mais elle est signalée.
auto_address_is_dynamic() { # auto_address_is_dynamic ADRESSE -> 0 si attribuée automatiquement
  command -v ip >/dev/null 2>&1 || return 1
  ip -4 -o addr show 2>/dev/null | grep -F " inet $1/" | grep -qw dynamic
}

auto_validate_host() {
  case "$1" in
    *[!0-9.]*) validate_hostname "$1" ;;
    *) validate_ipv4 "$1" ;;
  esac
}

# ── Place et mémoire ──────────────────────────────────────────────────────────
# Mesuré sur une installation neuve (Ubuntu 26.04) : une fois le fichier extrait,
# Docker, les images et les bases occupent encore 2,6 Go, et Tempo au repos
# 1,2 Go de mémoire. En dessous, l'installation échouerait en cours de route :
# elle est refusée avant d'avoir rien changé.
auto_free_mb() { # auto_free_mb CHEMIN -> Mo libres là où ce chemin sera écrit
  local probe="$1"
  while [[ ! -d "$probe" && "$probe" != / ]]; do probe="$(dirname "$probe")"; done
  df -Pm "$probe" 2>/dev/null | awk 'NR==2 {print $4}'
}

auto_memory_mb() { # auto_memory_mb [FICHIER] -> Mo de mémoire vive du serveur
  awk '/^MemTotal:/ {print int($2 / 1024)}' "${1:-/proc/meminfo}" 2>/dev/null
}

# Une mesure illisible ne bloque jamais : seul un manque certain arrête.
auto_check_resources() { # auto_check_resources MO_LIBRES MO_DE_MÉMOIRE
  local free="$1" memory="$2"
  if [[ "$free" =~ ^[0-9]+$ ]]; then
    (( free >= 3072 )) \
      || die "Place insuffisante sur ce serveur : ${free} Mo libres, il en faut encore au moins 3 Go (10 Go conseillés, pour les sauvegardes). Agrandissez le disque, puis relancez."
    (( free >= 10240 )) \
      || warn "Moins de 10 Go libres (${free} Mo) : Tempo s'installe, mais les sauvegardes manqueront vite de place."
  fi
  if [[ "$memory" =~ ^[0-9]+$ ]]; then
    (( memory >= 1500 )) \
      || die "Mémoire insuffisante sur ce serveur : ${memory} Mo, il en faut au moins 2 Go (4 Go conseillés). Augmentez la mémoire de la machine, puis relancez."
    (( memory >= 2900 )) \
      || warn "Moins de 3 Go de mémoire (${memory} Mo) : Tempo fonctionnera à l'étroit ; 4 Go sont conseillés."
  fi
}

# Un port déjà pris ferait échouer l'installation à sa toute dernière étape,
# après avoir tout installé : il est contrôlé d'abord.
auto_check_port() { # auto_check_port PORT OPTION EXEMPLE
  local port="$1" option="$2" example="$3"
  command -v ss >/dev/null 2>&1 || return 0
  if [[ -n "$(ss -ltnH "sport = :${port}" 2>/dev/null | head -n1)" ]]; then
    die "Le port ${port} est déjà utilisé sur ce serveur. Arrêtez le service qui l'occupe, ou relancez avec ${option} ${example}."
  fi
}
