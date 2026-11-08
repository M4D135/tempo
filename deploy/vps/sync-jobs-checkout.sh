#!/usr/bin/env bash
# Aligne le checkout des tâches planifiées (repo-jobs) sur la release active
# (constat X1). Les tâches ne lisent plus repo-work, que le déploiement avance
# avant sa porte : elles tournent pendant un déploiement et après un
# déploiement raté. Appelé par install.sh après validation de la bascule, et
# par le manuel de retour arrière après avoir repointé current.
set -euo pipefail

readonly app_root="$HOME/apps/tempo"
readonly source_dir="$app_root/repo-work"
readonly jobs_dir="$app_root/repo-jobs"

release_commit=$(tr -d '\r\n' <"$app_root/current/source-commit")
[[ "$release_commit" =~ ^[0-9a-f]{40,64}$ ]] || { echo "Empreinte de release invalide." >&2; exit 1; }

# Premier passage : arbre de travail Git du même dépôt, détaché.
if ! git -C "$jobs_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git -C "$source_dir" worktree prune
    git -C "$source_dir" worktree add --detach --quiet "$jobs_dir" "$release_commit"
fi
[ -z "$(git -C "$jobs_dir" status --porcelain=v1)" ] \
    || { echo "Le checkout des tâches contient des modifications locales : rien n'est changé." >&2; exit 1; }
git -C "$jobs_dir" checkout --detach --quiet "$release_commit"
(cd "$jobs_dir" && pnpm install --frozen-lockfile --prefer-offline >/dev/null)
echo "Checkout des tâches aligné sur $release_commit"
