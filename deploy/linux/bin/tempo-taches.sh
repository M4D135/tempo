#!/usr/bin/env bash
# Minuteurs métier d'une instance Linux. Les choix sont inclus dans ses sauvegardes.
set -Eeuo pipefail
umask 077

jobs=(accrual attendance-reminders closeout email-outbox offboarding-sweep projection recharge reminders retention shift-swap-expiry backup restore-test)
labels=("Acquisition des droits" "Rappels de pointage" "Clôture des soldes" "Courriels en attente" "Départs" "Projection des soldes" "Programmes de recharge" "Rappels quotidiens" "Purge de conservation" "Expiration des échanges" "Sauvegarde locale (brève interruption)" "Test de restauration sur copie")
scripts=(run-accrual run-attendance-reminders close-year run-email-outbox run-offboarding-sweep run-projection-alerts run-recharge-programs run-reminders run-retention run-shift-swap-expiry)

fail() { printf 'Tempo : %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
Tâches planifiées de Tempo (PROD)
  --etat                     choix enregistrés et état réel des minuteurs
  --activer NOM [NOM ...]    programmer les tâches indiquées
  --desactiver NOM [...]     suspendre les prochains passages
  --retablir                 rétablir les choix (toutes les tâches à la première installation)
  --tout-activer             activer les douze tâches, même après une suspension
  --menu                     choisir une tâche à activer ou désactiver
  --state-dir DOSSIER        à placer avant l'action (défaut /var/lib/tempo-linux)
Un minuteur persistant peut rattraper un passage manqué dès son activation.
HELP
  printf 'Noms : %s\n' "${jobs[*]}"
}
index_of() {
  local i
  for i in "${!jobs[@]}"; do
    if [[ "$1" == "${jobs[i]}" ]]; then printf '%s' "$i"; return; fi
  done
  fail "Tâche inconnue : $1"
}

state=/var/lib/tempo-linux
if [[ ${1:-} == --state-dir ]]; then state="${2:?Répertoire manquant}"; shift 2; fi
action="${1:---menu}"
if (( $# )); then shift; fi
case "$action" in
  --help|-h) usage; exit ;;
  --activer|--desactiver) (( $# > 0 )) || fail "Indiquez un nom de tâche (voir --help)." ;;
  --executer) (( $# == 1 )) || fail "Une tâche est attendue." ;;
  --etat|--retablir|--tout-activer|--menu) (( $# == 0 )) || fail "Arguments inattendus." ;;
  *) fail "Action inconnue : $action (voir --help)." ;;
esac
for job in "$@"; do index_of "$job" >/dev/null; done
[[ $EUID == 0 && -d /run/systemd/system ]] || fail "Exécutez cette commande en root dans la VM Linux avec systemd."
[[ "$state" = /* && -f "$state/instance.json" ]] || fail "Instance Tempo introuvable : $state"
state="$(cd -- "$state" && pwd -P)"
[[ ! "$state" =~ [[:cntrl:]] ]] || fail "Chemin d'instance inutilisable dans une unité systemd."
[[ "$(stat -c '%u:%a' "$state")" == 0:700 ]] || fail "Le répertoire d’état doit être privé (root, 0700)."
pack="$(readlink -f -- "$state/current-package")" || fail "Pack de l’instance introuvable."
[[ "$pack" == "$state"/releases/*/pack ]] || fail "Le pack doit appartenir aux releases de cette instance."
[[ -f "$pack/deploy/linux/lib/common.sh" ]] || fail "Pack de l'instance introuvable."
source "$pack/deploy/linux/lib/common.sh"
TEMPO_STATE_DIR="$state"
state_load
[[ "$(state_get profile)" == standard && "$(state_get status)" == pret ]] || fail "L'instance doit être une installation standard prête."
instance="$(state_get instanceId)"
prefix="tempo-${instance}-job"
directory="$state/outils-taches"
runner="$directory/tempo-taches.sh"
selection="$state/secrets/taches-activees"
unit() { printf '%s-%s.timer' "$prefix" "$1"; }

if [[ "$action" == --executer ]]; then
  idx="$(index_of "$1")"
  [[ -f "$selection" ]] && grep -Fxq -- "$1" "$selection" || exit 0
  [[ ! -d "$state/.release-operation.lock" && ! -d "$state/.backup-restore.lock" ]] || fail "Maintenance en cours ; consultez le journal de la tâche."
  case "$1" in
    backup) exec bash "$pack/deploy/linux/bin/tempo-backup.sh" --state-dir "$state" ;;
    restore-test)
      latest=''
      for manifest in "$state"/backups/*/manifest.json; do
        candidate="${manifest%/manifest.json}"
        [[ -f "$manifest" && ! -L "$candidate" && "$candidate" != *.partial ]] || continue
        if [[ -z "$latest" || "$manifest" -nt "$latest/manifest.json" ]]; then latest="$candidate"; fi
      done
      [[ -n "$latest" ]] || fail "Aucune sauvegarde complète pour le test de restauration."
      exec bash "$pack/deploy/linux/bin/tempo-restore.sh" --state-dir "$state" --from "$latest" --disposable --env all
      ;;
  esac
  state_export
  exec_args=(node --import tsx "scripts/${scripts[idx]}.ts")
  compose exec -T tempo-prod sh -ec 'test "$TEMPO_ENV" = prod && exec "$@"' tempo "${exec_args[@]}"
  exit
fi

selected=()
load_selection() {
  local name
  selected=()
  if [[ -f "$selection" ]]; then
    while IFS= read -r name || [[ -n "$name" ]]; do
      index_of "$name" >/dev/null
      selected+=("$name")
    done < "$selection"
  fi
}
wanted() { local name; for name in "${selected[@]}"; do [[ "$name" != "$1" ]] || return 0; done; return 1; }
status() {
  local i job timer desired enabled active
  printf '%-20s %-10s %-12s %-12s %s\n' 'TÂCHE' 'SOUHAITÉE' 'AU DÉMARRAGE' 'ACTUELLEMENT' 'TRAITEMENT'
  for i in "${!jobs[@]}"; do
    job="${jobs[i]}"; timer="$(unit "$job")"; desired=non
    if wanted "$job"; then desired=oui; fi
    enabled="$(systemctl is-enabled "$timer" 2>/dev/null)" || enabled="${enabled:-absent}"
    active="$(systemctl is-active "$timer" 2>/dev/null)" || active="${active:-inconnu}"
    printf '%-20s %-10s %-12s %-12s %s\n' "$job" "$desired" "$enabled" "$active" "${labels[i]}"
  done
}
load_selection
if [[ "$action" == --etat ]]; then status; exit; fi
if [[ "$action" == --menu ]]; then
  [[ -t 0 ]] || fail "Un terminal est nécessaire. Utilisez --etat, --activer NOM ou --retablir."
  while true; do
    load_selection; status
    printf '\nNom de la tâche à modifier, R pour rétablir les choix, Entrée pour quitter : '
    read -r job || exit 0
    [[ -n "$job" ]] || exit 0
    if [[ "$job" == R ]]; then
      printf 'Rétablir les tâches choisies ? Un passage manqué peut démarrer. Tapez OUI : '
      read -r reply || exit 0
      if [[ "$reply" == OUI ]]; then bash "${BASH_SOURCE[0]}" --state-dir "$state" --retablir; fi
      continue
    fi
    if ! (index_of "$job") >/dev/null; then continue; fi
    change=--activer
    if wanted "$job"; then change=--desactiver; fi
    printf '%s %s ? Un passage manqué peut démarrer à l’activation. Tapez OUI : ' "$change" "$job"
    read -r reply || exit 0
    if [[ "$reply" == OUI ]]; then bash "${BASH_SOURCE[0]}" --state-dir "$state" "$change" "$job"; fi
  done
fi

install -d -m 0700 "$directory"
exec 9>"$directory/gestion.lock"
flock -x 9
load_selection
# Une liste enregistrée vide signifie que le technicien a tout suspendu.
if [[ "$action" == --tout-activer || ( "$action" == --retablir && ! -e "$selection" ) ]]; then
  selected=("${jobs[@]}")
fi
tmp="$(mktemp -d "$directory/.installation.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
if [[ ! "${BASH_SOURCE[0]}" -ef "$runner" ]]; then
  install -m 0700 "${BASH_SOURCE[0]}" "$tmp/runner"
  mv -f -- "$tmp/runner" "$runner"
fi
# Quote literal arguments for systemd ExecStart, including its two expansion syntaxes.
unit_arg() {
  local value="$1"
  value="${value//\\/\\\\}"; value="${value//\"/\\\"}"
  value="${value//%/%%}"; value="${value//\$/\$\$}"
  printf '"%s"' "$value"
}
# Units share the source release's calendar, persistence, jitter and run timeout.
for job in "${jobs[@]}"; do
  base="$prefix-$job"
  source_unit="$pack/deploy/vps/tempo-$job"
  [[ -s "$source_unit.timer" && -s "$source_unit.service" ]] || fail "Définition manquante pour $job."
  timeout="$(sed -n 's/^TimeoutStartSec=//p' "$source_unit.service")"
  [[ "$timeout" =~ ^[0-9]+(min|s)?$ ]] || fail "Durée invalide pour $job."
  sed "/^Unit=/d" "$source_unit.timer" >"$tmp/$base.timer"
  cat >"$tmp/$base.service" <<UNIT
[Unit]
Description=Tempo - $job ($instance)
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
UMask=0077
ExecStart=/bin/bash $(unit_arg "$runner") --state-dir $(unit_arg "$state") --executer $job
TimeoutStartSec=$timeout
UNIT
done
for definition in "$tmp"/"$prefix"-*; do
  dest="/etc/systemd/system/${definition##*/}"
  if ! cmp -s "$definition" "$dest"; then
    staged="$(mktemp /etc/systemd/system/.tempo-taches.XXXXXX)"
    install -m 0644 "$definition" "$staged"
    mv -f -- "$staged" "$dest"
  fi
done
systemctl daemon-reload
# Commit the operator's intent atomically before asking systemd. A retry after
# interruption replays the same selection. A deliberately empty list is valid.
: > "$tmp/selection"
for job in "${jobs[@]}"; do
  keep=no
  if wanted "$job"; then keep=yes; fi
  for changed in "$@"; do
    [[ "$job" == "$changed" ]] || continue
    if [[ "$action" == --activer ]]; then keep=yes; else keep=no; fi
  done
  if [[ "$keep" == yes ]]; then printf '%s\n' "$job" >> "$tmp/selection"; fi
done
mv -f -- "$tmp/selection" "$selection"
load_selection
for job in "${jobs[@]}"; do
  timer="$(unit "$job")"
  if wanted "$job"; then
    systemctl enable --now "$timer" >/dev/null
    systemctl is-enabled --quiet "$timer" && systemctl is-active --quiet "$timer" || fail "Minuteur non confirmé : $timer. Relancez --retablir."
  elif systemctl is-enabled --quiet "$timer" || systemctl is-active --quiet "$timer"; then
    systemctl disable --now "$timer"
  fi
done
status
printf '\nProchains passages : systemctl list-timers --all %q\n' "$prefix-*"
