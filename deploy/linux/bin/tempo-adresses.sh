#!/usr/bin/env bash
# tempo-adresses.sh — par quelles adresses Tempo répond, et le certificat qui
# les couvre.
#
# Tempo répond par toute adresse et tout nom qui mènent à ce serveur. Le
# certificat, lui, doit nommer ces adresses : cet outil les relève, émet le
# certificat par l'autorité locale de l'instance et le réémet quand elles
# changent. Les postes installent une seule fois le certificat de l'autorité,
# depuis la page http://ADRESSE/certificat.
#
#   tempo-adresses.sh                     affiche adresses, certificat et suivi
#   tempo-adresses.sh --appliquer         remet proxy, certificat et suivi d'aplomb
#   tempo-adresses.sh --ajouter ADRESSE   déclare une adresse ou un nom de plus
#                                         (adresse du PC hôte, nom DNS) ; répétable
#   tempo-adresses.sh --retirer ADRESSE   retire une déclaration ; répétable
#   tempo-adresses.sh --suivi on|off      installe ou retire le service de suivi
#   tempo-adresses.sh --surveiller        boucle du service de suivi (systemd)
#
#   --state-dir DIR   répertoire d'état de l'instance (défaut /var/lib/tempo-linux)
#   --help            affiche cette aide
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"
# shellcheck source=../lib/proxy.sh
source "${HERE}/../lib/proxy.sh"

TEMPO_STATE_DIR="${TEMPO_STATE_DIR:-/var/lib/tempo-linux}"
ACTION=show
WATCH_MODE=""
# Appel depuis une mise à jour, qui tient déjà le verrou et conduit l'état de
# l'instance : ni verrou, ni contrôle d'état, ni affichage ici.
IN_OPERATION=0
ADD=()
REMOVE=()

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    --appliquer) ACTION=apply ;;
    --ajouter) ADD+=("${2:?}"); ACTION=apply; shift ;;
    --retirer) REMOVE+=("${2:?}"); ACTION=apply; shift ;;
    --suivi) WATCH_MODE="${2:?}"; ACTION=watch-toggle; shift ;;
    --surveiller) ACTION=watch ;;
    --dans-operation) IN_OPERATION=1 ;;
    --help|-h) usage ;;
    *) die "Option inconnue : $1 (voir --help)." ;;
  esac
  shift
done
validate_state_directory "$TEMPO_STATE_DIR"

# ── Verrou : une seule opération touche l'instance à la fois ──────────────────
ADDR_LOCK=""
addr_lock() {
  local lock="${TEMPO_STATE_DIR}/.release-operation.lock"
  mkdir "$lock" 2>/dev/null || return 1
  printf '%s\n' "$$" >"${lock}/pid"
  ADDR_LOCK="$lock"
}
addr_unlock() {
  if [[ -n "$ADDR_LOCK" && "$(cat "${ADDR_LOCK}/pid" 2>/dev/null || true)" == "$$" ]]; then
    rm -f -- "${ADDR_LOCK}/pid"
    rmdir -- "$ADDR_LOCK" 2>/dev/null || true
  fi
  ADDR_LOCK=""
}
trap addr_unlock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

addr_load() {
  state_load
  state_export
}

# ── Affichage ─────────────────────────────────────────────────────────────────
addr_show() {
  local format host kind locals relays declared missing cert until as_root="sudo "
  command -v sudo >/dev/null 2>&1 || as_root=""
  format="$(proxy_format)"
  if [[ "$format" != 2 ]]; then
    printf '\nTempo ne répond ici que par une seule adresse : %s\n' "$(proxy_origin_of "$TEMPO_LAN_HOST")"
    printf 'Pour qu’il réponde par toute adresse de ce serveur : %s%s --appliquer\n' "$as_root" "${BASH_SOURCE[0]}"
    return 0
  fi
  locals="$(proxy_local_addresses)"
  relays="$(proxy_relay_addresses)"
  declared="$(proxy_declared)"
  printf '\nTempo répond par :\n'
  while IFS= read -r host; do
    [[ -n "$host" ]] || continue
    kind="adresse de ce serveur"
    if grep -qxF -- "$host" <<<"$relays"; then kind="adresse du PC hôte (relais)"
    elif grep -qxF -- "$host" <<<"$declared"; then kind="déclaré"
    elif proxy_is_name "$host"; then kind="nom de ce serveur"; fi
    printf '  %-34s %s\n' "$(proxy_origin_of "$host")" "$kind"
  done < <(proxy_reachable_hosts)

  cert="$(proxy_site_cert)"
  if [[ -s "$cert" ]]; then
    until="$(proxy_cert_field "$cert" enddate)"
    printf '\nCertificat du serveur : valable jusqu’au %s, renouvelé tout seul.\n' "$until"
    missing="$(LC_ALL=C comm -23 <(proxy_san_wanted) <(proxy_san_of "$cert") | sed 's/^[A-Z]*://' | tr '\n' ' ')"
    if [[ -n "${missing// /}" ]]; then
      printf '  Pas encore couvert : %s— %s%s --appliquer\n' "$missing" "$as_root" "${BASH_SOURCE[0]}"
    fi
  fi
  printf '\nSur chaque poste, une seule fois : installer le certificat de ce serveur.\n'
  printf '  Page d’aide et téléchargement   %s/certificat\n' "$(proxy_http_of "$(proxy_best_host)")"
  printf '  Empreinte SHA-256 à comparer    %s\n' "$(proxy_ca_fingerprint)"
  if proxy_watch_active; then
    printf '\nSuivi automatique : actif (%s).\n' "$(proxy_watch_unit)"
  else
    printf '\nSuivi automatique : inactif. Après un changement d’adresse : %s%s --appliquer\n' "$as_root" "${BASH_SOURCE[0]}"
  fi
  if [[ -z "$relays" && -n "$(proxy_virtual_gateway)" ]]; then
    local version arch
    version="$(state_get release.version 2>/dev/null || true)"
    case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) arch="$(uname -m)" ;; esac
    printf '\nCe serveur est une machine virtuelle derrière son hôte (%s) : seul ce PC\n' "$(proxy_virtual_gateway)"
    printf 'l’atteint. Pour que les postes du réseau y accèdent, lancez sur ce PC le\n'
    printf 'fichier d’installation de Tempo (cette version ou une plus récente) :\n'
    printf '    sudo bash tempo-installer-hors-ligne-%s-%s.sh --relais %s\n' "${version:-<version>}" "$arch" "$(proxy_best_host)"
    printf 'Les postes passeront par l’adresse du PC ; le certificat suivra dans la minute.\n'
    printf 'PC sous Windows ou macOS : passez plutôt la machine virtuelle en pont (bridge)\n'
    printf 'dans son hyperviseur ; Tempo suivra sa nouvelle adresse.\n'
  fi
}

# ── Déclarations ──────────────────────────────────────────────────────────────
addr_normalize() { # adresse ou nom -> forme enregistrée ; arrêt si la forme est refusée
  local value
  value="$(proxy_lower "$1")"
  if proxy_is_ipv4 "$value" || proxy_is_name "$value"; then
    printf '%s' "$value"
  else
    die "Adresse ou nom refusé : « $1 ». Attendu : une adresse IPv4 (192.168.1.50) ou un nom (tempo.exemple.lan)."
  fi
}

addr_declare() {
  local file value kept line
  file="$(proxy_declared_file)"
  if (( ${#REMOVE[@]} )) && [[ -f "$file" ]]; then
    kept=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      value="${line%%#*}"
      value="$(proxy_lower "${value//[[:space:]]/}")"
      local drop=0 candidate
      for candidate in "${REMOVE[@]}"; do
        if [[ -n "$value" && "$value" == "$(addr_normalize "$candidate")" ]]; then drop=1; fi
      done
      (( drop )) || kept+="${line}"$'\n'
    done <"$file"
    printf '%s' "$kept" >"${file}.new"
    chmod 0644 "${file}.new"
    mv -f -- "${file}.new" "$file"
    # Un retrait repart de la seule liste voulue : l'adresse quitte le certificat.
    PROXY_REBUILD=1
  fi
  if (( ${#ADD[@]} )); then
    if [[ ! -f "$file" ]]; then
      printf '# Adresses et noms supplémentaires par lesquels les postes atteignent Tempo.\n# Un par ligne. Géré par tempo-adresses.sh --ajouter / --retirer.\n' >"$file"
      chmod 0644 "$file"
    fi
    for value in "${ADD[@]}"; do
      value="$(addr_normalize "$value")"
      if ! proxy_declared | grep -qxF -- "$value"; then printf '%s\n' "$value" >>"$file"; fi
    done
  fi
}

# ── Application ───────────────────────────────────────────────────────────────
addr_apply() {
  [[ "${EUID}" -eq 0 ]] || die "Droits d'administration requis : relancez avec sudo."
  addr_load
  [[ "$(proxy_format)" != 0 ]] || die "Aucune configuration de proxy dans ${TEMPO_STATE_DIR} : reprenez l'installation."
  if (( IN_OPERATION )); then
    proxy_apply full
    [[ -z "$PROXY_APPLY_CHANGES" ]] || ok "$PROXY_APPLY_CHANGES"
    return 0
  fi
  [[ "$(state_get status)" == pret ]] \
    || die "L'instance n'est pas prête (état « $(state_get status) ») : terminez d'abord son installation ou sa mise à jour."
  addr_lock || die "Une autre opération est en cours sur cette instance : réessayez dans un instant."
  # Les formes sont contrôlées avant toute écriture.
  local value
  for value in ${ADD[@]+"${ADD[@]}"} ${REMOVE[@]+"${REMOVE[@]}"}; do addr_normalize "$value" >/dev/null; done
  addr_declare
  proxy_apply full
  addr_unlock
  if [[ -n "$PROXY_APPLY_CHANGES" ]]; then ok "$PROXY_APPLY_CHANGES"; else ok "Proxy et certificat déjà à jour"; fi
  if proxy_watch_supported; then
    if proxy_install_watch; then ok "Suivi automatique des adresses actif"; else warn "Le service de suivi n'a pas démarré : journalctl -u $(proxy_watch_unit)"; fi
  fi
  addr_show
}

# ── Suivi ─────────────────────────────────────────────────────────────────────
# Quelque chose attend-il d'être appliqué ? Contrôle sans verrou ni écriture.
addr_pending() {
  local work rc=1
  [[ -z "$(proxy_leaf_reason)" ]] || return 0
  work="$(mktemp -d "${TMPDIR:-/tmp}/tempo-adresses.XXXXXX")" || return 1
  proxy_render_caddyfile "${work}/Caddyfile"
  cmp -s "${work}/Caddyfile" "$(proxy_caddyfile)" || rc=0
  if (( rc )); then
    proxy_render_page "${work}/certificat.html" "$(proxy_site_cert)"
    cmp -s "${work}/certificat.html" "$(proxy_page_file)" || rc=0
  fi
  rm -rf -- "$work"
  return "$rc"
}

addr_auto_once() {
  # Jamais pendant une installation, une mise à jour, une sauvegarde ou une
  # restauration : ces opérations tiennent leur verrou.
  if [[ -d "${TEMPO_STATE_DIR}/.release-operation.lock" || -d "${TEMPO_STATE_DIR}/.backup-restore.lock" ]]; then return 0; fi
  addr_load
  [[ "$(state_get status)" == pret && "$(proxy_format)" == 2 ]] || return 0
  proxy_discover_relay
  addr_pending || return 0
  addr_lock || return 0
  proxy_apply auto
  addr_unlock
  [[ -z "$PROXY_APPLY_CHANGES" ]] || printf 'Tempo : %s\n' "$PROXY_APPLY_CHANGES"
}

addr_watch() {
  [[ "${EUID}" -eq 0 ]] || die "Droits d'administration requis."
  local fifo="${TEMPO_STATE_DIR}/.adresses-suivi.fifo" monitor="" interval line
  trap 'if [[ -n "$monitor" ]]; then kill "$monitor" 2>/dev/null || true; fi; rm -f -- "$fifo"; addr_unlock' EXIT
  printf 'Tempo : suivi des adresses de %s\n' "$TEMPO_STATE_DIR"
  while true; do
    # L'écoute démarre AVANT le contrôle : un changement survenu pendant qu'il
    # tourne attend dans le tube au lieu d'être perdu.
    monitor=""
    rm -f -- "$fifo"
    if command -v ip >/dev/null 2>&1 && mkfifo -m 0600 "$fifo" 2>/dev/null; then
      exec 9<>"$fifo"
      ip -4 monitor address >&9 2>/dev/null &
      monitor=$!
    fi
    # Sous-interpréteur : un arrêt y rend son verrou et ne coupe pas le suivi.
    ( trap addr_unlock EXIT; addr_auto_once ) || true
    # Machine virtuelle derrière son hôte : le relais est réinterrogé chaque
    # minute, parce que c'est le PC hôte qui change de réseau, pas ce serveur.
    interval=3600
    if [[ -n "$(proxy_virtual_gateway)" ]]; then interval=60; fi
    if [[ -n "$monitor" ]]; then
      read -r -t "$interval" -u 9 line || true
      kill "$monitor" 2>/dev/null || true
      wait "$monitor" 2>/dev/null || true
      monitor=""
      exec 9<&-
      rm -f -- "$fifo"
      # Les changements arrivent par rafales (carte qui monte, bail DHCP).
      sleep 3
    else
      sleep "$interval"
    fi
  done
}

case "$ACTION" in
  show)
    addr_load
    addr_show
    ;;
  apply) addr_apply ;;
  watch-toggle)
    [[ "${EUID}" -eq 0 ]] || die "Droits d'administration requis : relancez avec sudo."
    addr_load
    case "$WATCH_MODE" in
      on)
        proxy_watch_supported || die "Le service de suivi demande systemd, root et une instance installée depuis un pack."
        proxy_install_watch || die "Le service de suivi n'a pas démarré : journalctl -u $(proxy_watch_unit)"
        ok "Suivi automatique des adresses actif ($(proxy_watch_unit))"
        ;;
      off)
        proxy_remove_watch || die "Retrait du service de suivi impossible."
        ok "Suivi automatique retiré. Après un changement d'adresse : ${BASH_SOURCE[0]} --appliquer"
        ;;
      auto)
        # Après une mise à jour : le service repart sur les outils du nouveau
        # pack, là où il peut exister ; ailleurs, rien n'est demandé.
        if proxy_watch_supported; then
          proxy_install_watch || warn "Le service de suivi n'a pas redémarré : journalctl -u $(proxy_watch_unit)"
        fi
        ;;
      *) die "--suivi attend « on » ou « off »." ;;
    esac
    ;;
  watch)
    addr_load
    addr_watch
    ;;
esac
