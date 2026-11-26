#!/usr/bin/env bash
# Public entry point of the extracted, checksum-verified Linux package.
#
# Sans argument dans un terminal, ouvre le menu d'installation et d'exploitation.
# --auto installe, reprend ou met à jour sans aucune question : c'est ce que fait
# le fichier d'installation hors ligne lancé sans option.
# --assistant garde l'accès direct à l'assistant testé ; les options de la CLI
# sans interaction sont toujours transmises au véritable installateur.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIZARD="${ROOT}/deploy/linux/bin/tempo-install-wizard.sh"
MENU="${ROOT}/deploy/linux/bin/tempo-menu.sh"
AUTO="${ROOT}/deploy/linux/bin/tempo-auto.sh"

# --relais / --relais-retirer : sur le PC qui héberge la machine virtuelle de
# Tempo, pose ou retire le relais qui la rend joignable depuis le réseau.
for arg in "$@"; do
  if [[ "$arg" == "--relais" || "$arg" == "--relais-retirer" ]]; then
    exec bash "${ROOT}/deploy/linux/bin/tempo-relais.sh" --pack-root "$ROOT" "$@"
  fi
done

for arg in "$@"; do
  if [[ "$arg" == "--auto" ]]; then
    exec bash "$AUTO" --pack-root "$ROOT" "$@"
  fi
done

if [[ $# -eq 0 ]]; then
  if [[ -t 0 ]]; then
    exec bash "$MENU" --pack-root "$ROOT"
  fi
  printf '✘ Aucun terminal interactif détecté : lecture clavier impossible.\n' >&2
  printf '  Pour un script ou une automatisation, relancez avec --non-interactive et\n' >&2
  printf '  toutes les options nécessaires (voir --help). Depuis un terminal,\n' >&2
  printf "  « sudo ./install-tempo.sh » ouvre le menu d'installation.\n" >&2
  exit 1
fi

for arg in "$@"; do
  if [[ "$arg" == "--menu" ]]; then
    exec bash "$MENU" --pack-root "$ROOT" "$@"
  fi
  if [[ "$arg" == "--assistant" ]]; then
    exec bash "$WIZARD" --pack-root "$ROOT" "$@"
  fi
done

exec bash "${ROOT}/deploy/linux/bin/install-tempo.sh" --pack-root "$ROOT" "$@"
