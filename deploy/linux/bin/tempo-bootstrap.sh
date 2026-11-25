#!/usr/bin/env bash
# Initialisation des trois organisations d'une instance Tempo locale.
#
# Chaque processus est initialisé DEPUIS SON PROPRE conteneur, avec son rôle
# applicatif : le bootstrap n'utilise jamais le rôle opérateur et n'insère
# aucune donnée métier. Les services du produit font le travail.
#
# Les mots de passe ne passent jamais par la ligne de commande : ils sont hérités
# du processus appelant (« -e NOM » sans valeur), ce qui les garde hors d'argv.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"

while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" ]] || die "--state-dir requis."
state_load
state_export

SECRETS_DIR="${TEMPO_STATE_DIR}/secrets"
ORGANIZATION="$(state_get organization)"
if [[ "$TEMPO_ADMIN_SETUP" == first-run ]]; then
  # L'administrateur de production naît dans le navigateur : l'état ne porte
  # aucune identité. Les comptes techniques de DEV et STAGING, eux, gardent les
  # nom et prénom génériques qu'ils ont toujours eus par défaut.
  ADMIN_EMAIL=""
  ADMIN_FIRST="Administrateur"
  ADMIN_LAST="Tempo"
else
  ADMIN_EMAIL="$(state_get adminEmail)"
  ADMIN_FIRST="$(state_get adminFirstName)"
  ADMIN_LAST="$(state_get adminLastName)"
fi
DEV_LOGIN="$(state_get devAdminLogin)"

bootstrap_one() { # bootstrap_one ENV EMAIL PRÉNOM NOM
  local env="$1" email="$2" first="$3" last="$4"
  info "Initialisation de l'environnement ${env}"
  # Le mot de passe est HéRITÉ par nom (-e NOM sans valeur) : il n'apparaît ni
  # dans argv, ni dans « docker inspect », ni dans les journaux.
  export TEMPO_BOOTSTRAP_ADMIN_PASSWORD
  TEMPO_BOOTSTRAP_ADMIN_PASSWORD="$(secret_value "${SECRETS_DIR}/env.secrets" "${env^^}_ADMIN_PASSWORD")"
  local extra=()
  if [[ "$TEMPO_PROFILE" == disposable-test && "$env" == staging ]]; then
    export TEMPO_DEV_ADMIN_PASSWORD="$TEMPO_BOOTSTRAP_ADMIN_PASSWORD"
    export TEMPO_DEV_ADMIN_ORG="$ORGANIZATION"
    extra=(-e TEMPO_DEV_ADMIN_PASSWORD -e TEMPO_DEV_ADMIN_ORG)
  fi
  compose run --rm --no-deps "${extra[@]}" \
    -e TEMPO_BOOTSTRAP_ADMIN_PASSWORD \
    "tempo-${env}" \
    node --import tsx deploy/linux/bootstrap/bootstrap-tenant.ts \
      --environment "$(instance_runtime_env "$env")" \
      --organization "$ORGANIZATION" \
      --admin-email "$email" \
      --admin-first-name "$first" \
      --admin-last-name "$last"
  unset TEMPO_BOOTSTRAP_ADMIN_PASSWORD TEMPO_DEV_ADMIN_PASSWORD TEMPO_DEV_ADMIN_ORG
}

# Première installation dans le navigateur : PROD ne reçoit NI organisation NI
# compte. À la place, la porte de l'assistant est posée dans sa base, avec la
# seule EMPREINTE du code d'installation. Rejouable : une porte déjà posée avec
# le même code ne change pas, une première installation déjà terminée est
# simplement constatée.
arm_first_run() {
  local code outcome state
  info "Première installation : ouverture de l'assistant de Tempo (aucun compte de production créé ici)"
  code="$(secret_value "$(first_run_code_file)" code)"
  export TEMPO_FIRST_RUN_CODE_HASH
  TEMPO_FIRST_RUN_CODE_HASH="$(setup_code_hash "$code")"
  outcome="$(compose run --rm --no-deps -e TEMPO_FIRST_RUN_CODE_HASH tempo-prod \
    node --import tsx deploy/linux/bootstrap/arm-first-run.ts --organization "$ORGANIZATION")" \
    || die "L'assistant de première installation n'a pas pu être ouvert (lignes ci-dessus)."
  unset TEMPO_FIRST_RUN_CODE_HASH
  case "$(printf '%s\n' "$outcome" | sed -n 's/^first-run: //p' | tail -n1)" in
    armed) state=pending; ok "Assistant de première installation ouvert, protégé par le code d'installation" ;;
    already-armed) state=pending; ok "Assistant de première installation déjà ouvert : code inchangé" ;;
    rearmed) state=pending; ok "Assistant de première installation : code d'installation remplacé par celui de cette instance" ;;
    already-completed) state=completed; ok "Première installation déjà terminée : le premier compte existe, rien n'est rouvert" ;;
    *) die "Réponse inattendue de l'assistant de première installation." ;;
  esac
  ( umask 077; printf '%s\n' "$state" >"$(first_run_state_file)" )
}

# Chaque environnement a son propre compte administrateur, avec une ADRESSE
# VALIDABLE : bootstrap-tenant refuse tout ce qui n'est pas un courriel. Le
# compte admin local de développement, lui, n'est pas créé ici : il est produit
# par le service provisionDevLocalAdmin, avec son identifiant littéral sans
# arobase, sous le contrôle de la même organisation.
if [[ "$TEMPO_ADMIN_SETUP" == first-run ]]; then
  arm_first_run
else
  bootstrap_one prod  "$ADMIN_EMAIL"                        "$ADMIN_FIRST" "$ADMIN_LAST"
fi
bootstrap_one dev     "dev-admin@${ORGANIZATION}.lan"        "$ADMIN_FIRST" "$ADMIN_LAST"
bootstrap_one staging "staging-admin@${ORGANIZATION}.lan"    "$ADMIN_FIRST" "$ADMIN_LAST"

if [[ "$TEMPO_ADMIN_SETUP" == first-run ]]; then
  if [[ "$(cat "$(first_run_state_file)" 2>/dev/null || true)" == completed ]]; then
    ok "DEV et STAGING initialisés ; PROD a déjà son premier compte (identifiant d'organisation « ${ORGANIZATION} », partagé PROD/DEV)"
  else
    ok "DEV et STAGING initialisés ; PROD attend son premier compte dans l'assistant de Tempo (identifiant d'organisation « ${ORGANIZATION} », partagé PROD/DEV)"
  fi
else
  ok "Trois organisations initialisées (organisation unique « ${ORGANIZATION} », slug partagé PROD/DEV, compte admin local DEV géré par le service)"
fi
