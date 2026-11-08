#!/usr/bin/env bash
# Point d'entrée interactif : chaque opération reste confiée aux outils du pack.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HERE}/../lib/common.sh"
source "${HERE}/../lib/install-menu.sh"

MENU_PACK_ROOT="$(cd "${HERE}/../../.." && pwd -P)"
MENU_STATE_DIR="/var/lib/tempo-linux"
while (( $# )); do
  case "$1" in
    --pack-root) MENU_PACK_ROOT="${2:?}"; shift ;;
    --state-dir) MENU_STATE_DIR="${2:?}"; shift ;;
    --menu) : ;;
    --help|-h) menu_usage; exit 0 ;;
    *) printf 'Option inconnue : %s. Voir --menu --help.\n' "$1" >&2; exit 1 ;;
  esac
  shift
done
[[ -d "$MENU_PACK_ROOT" ]] || { printf 'Pack introuvable.\n' >&2; exit 1; }
MENU_PACK_ROOT="$(cd "$MENU_PACK_ROOT" && pwd -P)"
[[ -t 0 ]] || { printf 'Le menu exige un terminal. Utilisez --non-interactive pour une automatisation.\n' >&2; exit 1; }
menu_valid_state "$MENU_STATE_DIR" || exit 1
menu_colors
trap 'menu_interrupted 130' INT
trap 'menu_interrupted 143' TERM
menu_main
