#!/usr/bin/env bash
# Publication canonique GitHub -> checkout VPS sans secret GitHub sur le VPS.
# Le commit est d'abord poussé et relu sur GitHub, puis transporté dans un
# bundle Git incrémental dont le VPS contrôle l'empreinte avant fast-forward.

set -euo pipefail

readonly SSH_TARGET=amiga
readonly REMOTE_ROOT=/home/ddd/apps/tempo
readonly REMOTE_REPO="$REMOTE_ROOT/repo-work"

repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"

[ "$(git branch --show-current)" = main ] \
    || { echo "Déploiement refusé : la branche courante doit être main." >&2; exit 1; }
[ -z "$(git status --porcelain=v1)" ] \
    || { echo "Déploiement refusé : le checkout Mac n'est pas propre." >&2; exit 1; }

local_commit=$(git rev-parse HEAD)
[[ "$local_commit" =~ ^[0-9a-f]{40}$ ]] \
    || { echo "Commit local invalide." >&2; exit 1; }

echo "Publication de $local_commit sur GitHub"
git push --porcelain origin main
published_commit=$(git ls-remote origin refs/heads/main | awk 'NR == 1 { print $1 }')
[ "$published_commit" = "$local_commit" ] \
    || { echo "GitHub ne pointe pas sur le commit publié." >&2; exit 1; }

remote_commit=$(ssh -o BatchMode=yes "$SSH_TARGET" \
    "git -C '$REMOTE_REPO' rev-parse HEAD")
[[ "$remote_commit" =~ ^[0-9a-f]{40}$ ]] \
    || { echo "Commit du checkout VPS invalide." >&2; exit 1; }
git merge-base --is-ancestor "$remote_commit" "$local_commit" \
    || { echo "Déploiement refusé : le checkout VPS n'est pas un ancêtre du commit GitHub." >&2; exit 1; }

transfer_dir=$(mktemp -d /tmp/tempo-publish.XXXXXX)
remote_partial="$REMOTE_ROOT/incoming/.tempo-${local_commit}.$$.bundle.partial"
cleanup() {
    rm -rf -- "$transfer_dir"
    ssh -o BatchMode=yes "$SSH_TARGET" "rm -f -- '$remote_partial'" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

if [ "$remote_commit" != "$local_commit" ]; then
    bundle="$transfer_dir/tempo-${local_commit}.bundle"
    git bundle create "$bundle" main "^$remote_commit"
    git bundle verify "$bundle" >/dev/null
    checksum=$(shasum -a 256 "$bundle" | awk '{ print $1 }')
    [[ "$checksum" =~ ^[0-9a-f]{64}$ ]] \
        || { echo "Empreinte du bundle invalide." >&2; exit 1; }

    ssh -o BatchMode=yes "$SSH_TARGET" "mkdir -p '$REMOTE_ROOT/incoming'; rm -f -- '$remote_partial'"
    scp -q "$bundle" "$SSH_TARGET:$remote_partial"

    ssh -o BatchMode=yes "$SSH_TARGET" bash -s -- \
        "$REMOTE_REPO" "$remote_commit" "$local_commit" "$checksum" "$remote_partial" <<'REMOTE'
set -euo pipefail
repo=$1
base_commit=$2
target_commit=$3
expected_checksum=$4
bundle=$5
trap 'rm -f -- "$bundle"' EXIT INT TERM

[[ "$base_commit" =~ ^[0-9a-f]{40}$ ]]
[[ "$target_commit" =~ ^[0-9a-f]{40}$ ]]
[[ "$expected_checksum" =~ ^[0-9a-f]{64}$ ]]
case "$bundle" in
    /home/ddd/apps/tempo/incoming/.tempo-[0-9a-f]*.bundle.partial) ;;
    *) echo "Chemin de bundle refusé." >&2; exit 1 ;;
esac
[ -f "$bundle" ]
printf '%s  %s\n' "$expected_checksum" "$bundle" | sha256sum -c - >/dev/null
git -C "$repo" bundle verify "$bundle" >/dev/null
[ -z "$(git -C "$repo" status --porcelain=v1)" ]
[ "$(git -C "$repo" rev-parse HEAD)" = "$base_commit" ]
git -C "$repo" fetch "$bundle" refs/heads/main:refs/remotes/origin/main
[ "$(git -C "$repo" rev-parse refs/remotes/origin/main)" = "$target_commit" ]
git -C "$repo" merge --ff-only refs/remotes/origin/main
[ "$(git -C "$repo" rev-parse HEAD)" = "$target_commit" ]
REMOTE
fi

echo "Déploiement VPS de $local_commit"
ssh -o BatchMode=yes "$SSH_TARGET" "bash '$REMOTE_REPO/deploy/vps/install.sh'"
curl -fsS --max-time 15 https://tempo.estrasse.fr/api/health \
    | grep -q '"status":"ok"'
echo "Tempo déployé : $local_commit"
