#!/usr/bin/env bash
# Bibliothèque sourcée par install.sh ; aucune écriture lors du chargement.

tempo_parse_install_args() {
    tempo_initialize_prod=0
    tempo_provision_only=0
    if [ "$#" -eq 0 ]; then return 0; fi
    if [ "$#" -eq 1 ] && [ "$1" = "--initialize-prod" ]; then
        tempo_initialize_prod=1
        return 0
    fi
    if [ "$#" -eq 1 ] && [ "$1" = "--provision-only" ]; then
        tempo_provision_only=1
        return 0
    fi
    echo "Usage : install.sh [--initialize-prod | --provision-only]" >&2
    return 64
}

tempo_check_production_state() {
    local expected=--initialized
    [ "$tempo_initialize_prod" -eq 0 ] || expected=--empty
    TEMPO_ENV=prod DATABASE_URL="$prod_url" \
        pnpm exec tsx scripts/check-production-state.ts "$expected"
}

tempo_provision_initial_production() {
    [ "$tempo_initialize_prod" -eq 1 ] || return 0
    # Le bootstrap vérifie à nouveau l'absence de données dans sa transaction.
    # Il crée ses ACL initiales ; aucun script de réparation n'est nécessaire.
    TEMPO_ENV=prod DATABASE_URL="$prod_url" \
        TEMPO_PLATFORM_ADMIN_EMAIL="$platform_admin_email" \
        TEMPO_BOOTSTRAP_CREDENTIALS_FILE="$SHARED/bootstrap-admin.credentials" \
        pnpm exec tsx scripts/bootstrap-prod.ts --initialize-empty-production
}

tempo_enable_initial_business_jobs() {
    # Décision David 04/10 : opt-in depuis l'application, y compris au bootstrap.
    echo "Timers : état existant préservé ; aucune activation par l'installation."
}
