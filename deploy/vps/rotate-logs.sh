#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
shared="$HOME/apps/tempo/shared"
[ -d "$shared/log" ] && [ ! -L "$shared/log" ] || { echo 'Répertoire des journaux invalide.' >&2; exit 1; }
# Le chemin est inséré dans une configuration logrotate, jamais dans du shell.
case "$shared" in *'"'*|*$'\n'*|*'\\'*) echo 'Chemin refusé.' >&2; exit 1;; esac
exec 9>"$shared/logrotate.lock"
flock -n 9 || exit 0
config=$(mktemp "$shared/.logrotate.XXXXXX")
trap 'rm -f -- "$config"' EXIT
cat >"$config" <<EOF
"$shared/log/*.log" {
    size 10M
    rotate 14
    maxage 30
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
EOF
logrotate --state "$shared/logrotate.state" "$config"
