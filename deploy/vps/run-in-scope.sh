#!/usr/bin/env bash
# Le scope hérite du terminal et de l'environnement ; systemd propage le code
# retour. Aucun lancement sans limites si le gestionnaire utilisateur refuse.
set -Eeuo pipefail
[ "$#" -gt 0 ] || { echo 'Commande requise.' >&2; exit 64; }
scope="tempo-install-$$-$(date +%s).scope"
exec systemd-run --user --scope --quiet --collect --unit="$scope" \
    -p MemoryHigh=6G -p MemoryMax=8G -p CPUWeight=25 \
    env TEMPO_INSTALL_SCOPE="$scope" nice -n 10 "$@"
