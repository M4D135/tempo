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
ADMIN_EMAIL="$(state_get adminEmail)"
ADMIN_FIRST="$(state_get adminFirstName)"
ADMIN_LAST="$(state_get adminLastName)"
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

# Chaque environnement a son propre compte administrateur, avec une ADRESSE
# VALIDABLE : bootstrap-tenant refuse tout ce qui n'est pas un courriel. Le
# compte admin local de développement, lui, n'est pas créé ici : il est produit
# par le service provisionDevLocalAdmin, avec son identifiant littéral sans
# arobase, sous le contrôle de la même organisation.
bootstrap_one prod    "$ADMIN_EMAIL"                        "$ADMIN_FIRST" "$ADMIN_LAST"
bootstrap_one dev     "dev-admin@${ORGANIZATION}.lan"        "$ADMIN_FIRST" "$ADMIN_LAST"
bootstrap_one staging "staging-admin@${ORGANIZATION}.lan"    "$ADMIN_FIRST" "$ADMIN_LAST"

ok "Trois organisations initialisées (organisation unique « ${ORGANIZATION} », slug partagé PROD/DEV, compte admin local DEV géré par le service)"
