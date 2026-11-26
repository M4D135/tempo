#!/usr/bin/env bash
# tempo-relais.sh — À LANCER SUR LE PC QUI HÉBERGE LA MACHINE VIRTUELLE de Tempo.
#
# Une machine virtuelle placée sur le réseau privé de son hôte (NAT de
# virt-manager, VirtualBox, VMware…) n'est joignable que depuis cet hôte : aucun
# poste du réseau ne l'atteint. Ce relais écoute les ports web du PC et confie
# chaque connexion au serveur Tempo de la machine virtuelle. Les postes ouvrent
# alors Tempo par l'adresse du PC, quelle qu'elle soit, sur n'importe quel réseau.
#
#   --relais ADRESSE        installe le relais vers la machine virtuelle (son IPv4)
#   --relais-retirer        retire le relais et ce qu'il a ouvert dans le pare-feu
#   --port-https N          port HTTPS écouté sur ce PC (défaut 443)
#   --port-http N           port HTTP écouté sur ce PC (défaut 80)
#   --cible-https N         port HTTPS de Tempo dans la machine virtuelle (défaut 443)
#   --cible-http N          port HTTP de Tempo dans la machine virtuelle (défaut 80)
#   --help                  affiche cette aide
#
# Le relais ne déchiffre rien : il ne détient ni certificat ni clé. Il transmet
# au serveur l'adresse réelle de chaque poste, et lui donne les adresses du PC
# pour que son certificat les couvre.
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"

RELAY_HOME="/opt/tempo-linux/relais"
RELAY_UNIT="tempo-relais.service"
RELAY_UNIT_FILE="/etc/systemd/system/${RELAY_UNIT}"
RELAY_FIREWALL_RECORD="${RELAY_HOME}/pare-feu"
RELAY_RUNTIME_MARK="${RELAY_HOME}/node-pose-par-le-relais"

ACTION=""
TARGET=""
PORT_HTTPS=443 PORT_HTTP=80 TARGET_HTTPS=443 TARGET_HTTP=80

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while (( $# )); do
  case "$1" in
    --relais) ACTION=install; TARGET="${2:?--relais attend l’adresse de la machine virtuelle}"; shift ;;
    --relais-retirer) ACTION=remove ;;
    --port-https) PORT_HTTPS="${2:?}"; shift ;;
    --port-http) PORT_HTTP="${2:?}"; shift ;;
    --cible-https) TARGET_HTTPS="${2:?}"; shift ;;
    --cible-http) TARGET_HTTP="${2:?}"; shift ;;
    --pack-root) shift ;;
    --help|-h) usage ;;
    *) die "Option inconnue : $1 (voir --help)." ;;
  esac
  shift
done
[[ -n "$ACTION" ]] || usage
[[ "${EUID}" -eq 0 ]] || die "Droits d'administration requis : relancez avec sudo."
tempo_systemd_available || die "Le relais est un service systemd : systemd est introuvable sur cette machine."

AS_ROOT="sudo "
command -v sudo >/dev/null 2>&1 || AS_ROOT=""

# ── Pare-feu du PC ────────────────────────────────────────────────────────────
# Seuls ufw et firewalld sont pilotés, et seulement s'ils sont actifs. Chaque
# ouverture faite ici est consignée, pour que le retrait défasse exactement cela.
firewall_open() { # firewall_open PORT…
  local port
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
    for port in "$@"; do
      ufw allow "${port}/tcp" comment 'Tempo relais' >/dev/null \
        || die "Ouverture du port ${port} dans ufw impossible."
      printf 'ufw %s\n' "$port" >>"$RELAY_FIREWALL_RECORD"
    done
    ok "Pare-feu ufw : ports $* ouverts"
  elif command -v firewall-cmd >/dev/null 2>&1 && [[ "$(firewall-cmd --state 2>/dev/null || true)" == running ]]; then
    for port in "$@"; do
      firewall-cmd --quiet --permanent --add-port="${port}/tcp" \
        || die "Ouverture du port ${port} dans firewalld impossible."
      printf 'firewalld %s\n' "$port" >>"$RELAY_FIREWALL_RECORD"
    done
    firewall-cmd --quiet --reload || true
    ok "Pare-feu firewalld : ports $* ouverts"
  fi
}

firewall_close() {
  local kind port reload=0
  [[ -f "$RELAY_FIREWALL_RECORD" ]] || return 0
  while read -r kind port; do
    [[ "$port" =~ ^[0-9]{1,5}$ ]] || continue
    case "$kind" in
      ufw) ufw delete allow "${port}/tcp" >/dev/null 2>&1 || true ;;
      firewalld) firewall-cmd --quiet --permanent --remove-port="${port}/tcp" 2>/dev/null || true; reload=1 ;;
    esac
  done < <(LC_ALL=C sort -u "$RELAY_FIREWALL_RECORD")
  if (( reload )); then firewall-cmd --quiet --reload 2>/dev/null || true; fi
}

# ── Retrait ───────────────────────────────────────────────────────────────────
relay_remove() {
  if [[ ! -f "$RELAY_UNIT_FILE" && ! -d "$RELAY_HOME" ]]; then
    ok "Aucun relais Tempo sur ce PC : rien à retirer"
    return 0
  fi
  systemctl disable --now "$RELAY_UNIT" >/dev/null 2>&1 || true
  rm -f -- "$RELAY_UNIT_FILE"
  systemctl daemon-reload
  firewall_close
  # Le Node embarqué n'est retiré que si le relais l'avait posé et qu'aucune
  # instance Tempo de cette machine ne s'en sert.
  if [[ -f "$RELAY_RUNTIME_MARK" && ! -f /var/lib/tempo-linux/instance.json ]]; then
    rm -rf -- "${TEMPO_RUNTIME_DIR}"
  fi
  rm -rf -- "$RELAY_HOME"
  rmdir -- /opt/tempo-linux 2>/dev/null || true
  ok "Relais Tempo retiré de ce PC"
}

# ── Installation ──────────────────────────────────────────────────────────────
port_owner() { # port_owner PORT -> « programme (service) » qui écoute, vide si le port est libre
  local line pid program unit
  command -v ss >/dev/null 2>&1 || return 0
  line="$(ss -ltnpH "sport = :$1" 2>/dev/null | head -n1)"
  [[ -n "$line" ]] || return 0
  pid="$(printf '%s' "$line" | sed -n 's/.*pid=\([0-9]*\).*/\1/p')"
  program="$(printf '%s' "$line" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p')"
  unit=""
  if [[ -n "$pid" ]]; then unit="$(ps -o unit= -p "$pid" 2>/dev/null | tr -d '[:space:]')"; fi
  printf '%s%s' "${program:-un autre programme}" "${unit:+ (${unit})}"
}

relay_node() { # -> chemin du Node qui fera tourner le relais
  local bundled="${TEMPO_OFFLINE_DIR:+${TEMPO_OFFLINE_DIR}/runtime/bin/node}" installed="${TEMPO_RUNTIME_DIR}/bin/node" system
  if [[ -n "$bundled" && -x "$bundled" ]]; then
    if [[ ! -x "$installed" ]] || ! cmp -s "$bundled" "$installed"; then
      install -d -m 0755 "${TEMPO_RUNTIME_DIR}" "${TEMPO_RUNTIME_DIR}/bin"
      install -m 0755 "$bundled" "$installed"
    fi
    printf '%s' "$installed"
    return 0
  fi
  if [[ -x "$installed" ]]; then printf '%s' "$installed"; return 0; fi
  system="$(command -v node 2>/dev/null || true)"
  if [[ -n "$system" ]] && "$system" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' 2>/dev/null; then
    printf '%s' "$system"
    return 0
  fi
  die "Node est introuvable sur ce PC. Lancez ce mode depuis le fichier d'installation hors ligne de Tempo : il apporte le sien."
}

relay_install() {
  local port owner node unit_text target_ok=1 address
  validate_ipv4 "$TARGET"
  for port in "$PORT_HTTPS" "$PORT_HTTP" "$TARGET_HTTPS" "$TARGET_HTTP"; do validate_port "$port" "Port"; done
  [[ "$PORT_HTTPS" != "$PORT_HTTP" ]] || die "Les ports HTTPS et HTTP de ce PC doivent être distincts."

  # Le relais se pose sur le PC HÔTE, pas dans la machine où Tempo tourne.
  if command -v ip >/dev/null 2>&1 && ip -4 -o addr show 2>/dev/null | grep -qF " inet ${TARGET}/"; then
    die "${TARGET} est une adresse de CETTE machine. Le relais se lance sur le PC qui héberge la machine virtuelle, avec l'adresse de la machine virtuelle."
  fi

  # Un relais déjà en place est remplacé : il libère ses ports avant le contrôle.
  systemctl stop "$RELAY_UNIT" >/dev/null 2>&1 || true
  for port in "$PORT_HTTPS" "$PORT_HTTP"; do
    owner="$(port_owner "$port")"
    if [[ -n "$owner" ]]; then
      die "Le port ${port} de ce PC est déjà utilisé par ${owner}. Arrêtez ce service (${AS_ROOT}systemctl disable --now NOM.service), ou choisissez un autre port avec --port-https / --port-http."
    fi
  done

  timeout 3 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$TARGET" "$TARGET_HTTPS" >/dev/null 2>&1 || target_ok=0

  local had_runtime=0
  [[ ! -x "${TEMPO_RUNTIME_DIR}/bin/node" ]] || had_runtime=1
  install -d -m 0755 /opt/tempo-linux "$RELAY_HOME" "${RELAY_HOME}/bin" "${RELAY_HOME}/lib" "${RELAY_HOME}/relais"
  node="$(relay_node)"
  # Copie autonome de cet outil et du relais : ni le retrait ni un redémarrage
  # n'ont besoin du fichier d'installation. Une relance depuis cette copie ne
  # se recopie pas sur elle-même.
  if [[ "$(cd "${HERE}/.." && pwd -P)" != "$(cd "$RELAY_HOME" && pwd -P)" ]]; then
    install -m 0644 "${HERE}/../relais/tempo-relais.mjs" "${RELAY_HOME}/relais/tempo-relais.mjs"
    install -m 0755 "${BASH_SOURCE[0]}" "${RELAY_HOME}/bin/tempo-relais.sh"
    install -m 0644 "${HERE}/../lib/common.sh" "${RELAY_HOME}/lib/common.sh"
  fi
  # Le Node embarqué posé ICI, pour le seul relais, est noté : le retrait le reprendra.
  if (( ! had_runtime )) && [[ -x "${TEMPO_RUNTIME_DIR}/bin/node" ]]; then : >"$RELAY_RUNTIME_MARK"; fi

  unit_text="[Unit]
Description=Tempo - relais vers la machine virtuelle (${TARGET})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${node} ${RELAY_HOME}/relais/tempo-relais.mjs --cible ${TARGET} --port-https ${PORT_HTTPS} --port-http ${PORT_HTTP} --cible-https ${TARGET_HTTPS} --cible-http ${TARGET_HTTP}
Restart=always
RestartSec=3
DynamicUser=yes
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target"
  printf '%s\n' "$unit_text" >"${RELAY_UNIT_FILE}.new"
  chmod 0644 "${RELAY_UNIT_FILE}.new"
  mv -f -- "${RELAY_UNIT_FILE}.new" "$RELAY_UNIT_FILE"
  systemctl daemon-reload
  systemctl enable "$RELAY_UNIT" >/dev/null 2>&1 || die "Activation du relais impossible."
  systemctl restart "$RELAY_UNIT" || die "Démarrage du relais impossible : journalctl -u ${RELAY_UNIT} -n 30"
  sleep 2
  if [[ "$(systemctl is-active "$RELAY_UNIT" 2>/dev/null || true)" != active ]]; then
    journalctl -u "$RELAY_UNIT" -n 15 --no-pager >&2 || true
    die "Le relais ne reste pas en marche."
  fi
  ok "Relais en marche : ports ${PORT_HTTPS} et ${PORT_HTTP} de ce PC vers ${TARGET}"

  firewall_close
  rm -f -- "$RELAY_FIREWALL_RECORD"
  firewall_open "$PORT_HTTPS" "$PORT_HTTP"

  local suffix=""
  [[ "$PORT_HTTPS" == 443 ]] || suffix=":${PORT_HTTPS}"
  printf '\nLe relais est en place sur ce PC.\n\n'
  printf '  Les postes du réseau ouvrent Tempo par l’adresse de ce PC :\n'
  while read -r address; do
    [[ -n "$address" ]] || continue
    printf '      https://%s%s\n' "$address" "$suffix"
  done < <("$node" --input-type=module -e 'import { hostAddresses } from "'"${RELAY_HOME}"'/relais/tempo-relais.mjs"; console.log(hostAddresses(undefined, process.argv[1]).join("\n"));' "$TARGET" 2>/dev/null || true)
  printf '  Si ce PC change de réseau, la même règle vaut avec sa nouvelle adresse.\n\n'
  if (( target_ok )); then
    printf '  Le serveur Tempo (%s) apprend ces adresses tout seul et les inscrit dans\n' "$TARGET"
    printf '  son certificat, en une minute environ.\n'
  else
    printf '  À vérifier : la machine virtuelle ne répond pas sur %s:%s en ce moment.\n' "$TARGET" "$TARGET_HTTPS"
    printf '  Le relais prendra dès qu’elle répondra ; si l’adresse est fausse, relancez\n'
    printf '  avec la bonne.\n'
  fi
  printf '\n  Retirer le relais : %s%s/bin/tempo-relais.sh --relais-retirer\n' "$AS_ROOT" "$RELAY_HOME"
}

case "$ACTION" in
  install) relay_install ;;
  remove) relay_remove ;;
esac
