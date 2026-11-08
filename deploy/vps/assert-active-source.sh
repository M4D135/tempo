#!/usr/bin/env bash
# Les jobs TypeScript s'exécutent dans repo-jobs, checkout dédié aligné sur la
# release active par sync-jobs-checkout.sh (constat X1), jamais dans repo-work
# que le déploiement avance avant sa porte. Ils ne s'exécutent que si ce
# checkout est exactement la source de la release active, sans modification.
# Pendant un déploiement (maintenance.lock tenu), un écart attendu entre la
# bascule de current et l'alignement reporte la tâche sans échec ni alerte.

set -euo pipefail

readonly app_root="$HOME/apps/tempo"
readonly source_dir="$app_root/repo-jobs"
readonly release_commit_file="$app_root/current/source-commit"

refuse() {
    if command -v flock >/dev/null 2>&1 && ! flock -n "$app_root/shared/maintenance.lock" true 2>/dev/null; then
        echo "Job reporté : déploiement en cours ($1)" >&2
        exit 0
    fi
    echo "Job refusé : $1" >&2
    exit 1
}

[ -f "$release_commit_file" ] || refuse "release Tempo active introuvable."
git -C "$source_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || refuse "checkout des tâches introuvable."

source_commit=$(git -C "$source_dir" rev-parse --verify 'HEAD^{commit}')
release_commit=$(tr -d '\r\n' <"$release_commit_file")
[[ "$release_commit" =~ ^[0-9a-f]{40,64}$ ]] || {
    echo "Job refusé : empreinte de release invalide." >&2
    exit 1
}
[ "$source_commit" = "$release_commit" ] || refuse "le checkout des tâches ne correspond pas à la release active."
[ -z "$(git -C "$source_dir" status --porcelain=v1)" ] || {
    echo "Job refusé : le checkout contient des modifications locales." >&2
    exit 1
}
