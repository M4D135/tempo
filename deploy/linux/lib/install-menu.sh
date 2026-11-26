#!/usr/bin/env bash
# Menu shell sans dépendance graphique. Aucun secret n'est ouvert ici.
MENU_ACTION_STARTED=0
MENU_CYAN="" MENU_DIM="" MENU_BOLD="" MENU_RESET=""

menu_usage() {
  printf '%s\n' 'Tempo — installation et gestion locale' \
    '  sudo ./install-tempo.sh                          ouvrir le menu' \
    '  sudo ./install-tempo.sh --menu --state-dir DIR   choisir une instance' \
    '  sudo ./install-tempo.sh --assistant              assistant direct' \
    '  ./install-tempo.sh --non-interactive --help      options automatisées' \
    'Le menu ne demande ni n’affiche de mot de passe.'
}

menu_colors() {
  if [[ -t 1 && "${TERM:-dumb}" != dumb && -z "${NO_COLOR+x}" ]]; then
    MENU_CYAN=$'\033[36m' MENU_DIM=$'\033[2m' MENU_BOLD=$'\033[1m' MENU_RESET=$'\033[0m'
  fi
}

menu_text() { printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177'; }
menu_line() { printf '%s%s%s\n' "$MENU_DIM" '  ──────────────────────────────────────────────────────' "$MENU_RESET"; }
menu_notice() { printf '\n  %s\n' "$*"; }
menu_read() { # variable, prompt — EOF ne déclenche jamais une opération.
  printf '\n  %s ' "$2"
  if ! IFS= read -r "$1"; then printf '\n  À bientôt.\n'; exit 0; fi
}
menu_pause() { local answer; menu_read answer 'Entrée pour revenir au menu…'; }
menu_interrupted() {
  printf '\n  Opération interrompue.\n'
  if [[ "$MENU_ACTION_STARTED" == 1 ]]; then
    printf '  Une opération avait démarré : conservez les données et les journaux.\n'
    printf '  Reprenez avec le même répertoire d’état ; aucune relance automatique.\n'
  fi
  exit "$1"
}
menu_valid_state() {
  local error
  if ! error="$(validate_state_directory "$1" 2>&1)"; then
    # Les validateurs communs colorent leurs erreurs : le menu respecte NO_COLOR.
    error="$(printf '%s' "$error" | sed $'s/\033\\[[0-9;]*m//g')"
    printf '\n  %s\n' "$error" >&2
    return 1
  fi
}
menu_state_value() {
  node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" get "${MENU_STATE_DIR}/instance.json" "$1" 2>/dev/null
}
menu_require_instance() {
  if [[ ! -f "${MENU_STATE_DIR}/instance.json" ]]; then
    menu_notice 'Aucune instance à cet emplacement. Choisissez « Installer » ou changez le répertoire.'
    return 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    menu_notice 'Node est nécessaire pour vérifier cet état. L’assistant peut reprendre une installation interrompue.'
    return 1
  fi
  if ! node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" validate "${MENU_STATE_DIR}/instance.json" >/dev/null 2>&1; then
    menu_notice 'État invalide ou incomplet. Préservez le répertoire ; aucune opération n’a été lancée.'
    return 1
  fi
}
menu_tool() {
  local script="${MENU_STATE_DIR}/current-package/deploy/linux/bin/$1"
  if [[ ! -f "$script" ]]; then
    menu_notice 'Les outils installés sont absents. Reprenez l’installation avec le même pack.' >&2
    return 1
  fi
  printf '%s' "$script"
}
menu_run() {
  local code=0
  MENU_ACTION_STARTED=1
  bash "$@" || code=$?
  MENU_ACTION_STARTED=0
  if (( code != 0 )); then
    printf '\n  L’opération a échoué (code %s). Relisez le diagnostic ci-dessus.\n' "$code"
    printf '  Conservez l’état et les journaux ; aucune nouvelle tentative automatique.\n'
  else
    menu_notice 'Opération terminée.'
  fi
}
menu_run_noninteractive() {
  # Santé, export et sauvegarde ne posent aucune question. La confirmation
  # reste dans le menu ; leurs sous-processus ne consomment jamais ses choix.
  menu_run "$@" </dev/null
}
menu_install() {
  local script="${MENU_PACK_ROOT}/deploy/linux/bin/tempo-install-wizard.sh" root="$MENU_PACK_ROOT"
  # Une relance utilise la version déjà installée, pas celle d’un autre bundle.
  if [[ -f "${MENU_STATE_DIR}/instance.json" && -f "${MENU_STATE_DIR}/current-package/deploy/linux/bin/tempo-install-wizard.sh" ]]; then
    menu_require_instance || return 0
    root="${MENU_STATE_DIR}/current-package"
    script="${root}/deploy/linux/bin/tempo-install-wizard.sh"
  fi
  menu_run "$script" --pack-root "$root" --state-dir "$MENU_STATE_DIR"
  printf '  Le menu reste sur son répertoire sélectionné (choix 7 pour en changer).\n'
}
menu_health() {
  local script
  menu_require_instance || return 0
  script="$(menu_tool tempo-health.sh)" || return 0
  menu_run_noninteractive "$script" --state-dir "$MENU_STATE_DIR"
}
menu_access() {
  local host port
  menu_require_instance || return 0
  host="$(menu_state_value lanHost)" || return 0
  port="$(menu_state_value httpsPort)" || return 0
  printf '\n  %sACCÈS À TEMPO%s\n' "$MENU_BOLD" "$MENU_RESET"
  # Les adresses par lesquelles Tempo répond aujourd'hui, le certificat et le
  # suivi sont dits par l'outil installé ; sans lui (pack plus ancien), l'adresse
  # de l'installation est rappelée.
  local addresses_tool="${MENU_STATE_DIR}/current-package/deploy/linux/bin/tempo-adresses.sh"
  if [[ -f "$addresses_tool" ]] && bash "$addresses_tool" --state-dir "$MENU_STATE_DIR" </dev/null 2>/dev/null | sed 's/^/  /'; then
    printf '\n'
  else
    printf '  Adresse : https://%s' "$host"
    [[ "$port" == 443 ]] || printf ':%s' "$port"
    printf '/login\n'
    printf '  Certificat public pour les postes du LAN :\n    '
    menu_text "${MENU_STATE_DIR}/caddy/tempo-lan-root-ca.crt"; printf '\n'
  fi
  if [[ "$(menu_state_value adminSetup)" == first-run ]]; then
    # Le premier compte naît dans le navigateur. Le code d'installation n'est pas
    # affiché ici : le menu indique seulement où le relire, en privé.
    if [[ "$(cat "${MENU_STATE_DIR}/first-run-state" 2>/dev/null || true)" == completed ]]; then
      printf '  Premier compte : déjà créé dans le navigateur lors de la dernière installation\n'
      printf '  ou reprise. Connectez-vous avec lui ; le code d’installation ne sert plus.\n'
    else
      printf '  Premier lancement : cette adresse ouvre l’assistant de Tempo tant qu’aucun\n'
      printf '  compte n’existe. Il demande le code d’installation, à relire en privé :\n    '
      printf 'sudo cat '; menu_text "${MENU_STATE_DIR}/secrets/first-run-code.txt"; printf '\n'
      printf '  Une fois le premier compte créé, ce code n’ouvre plus rien.\n'
    fi
    printf '  Comptes techniques DEV et STAGING, à consulter uniquement dans votre terminal privé :\n    '
  else
    printf '  Identifiants initiaux, à consulter uniquement dans votre terminal privé :\n    '
  fi
  menu_text "${MENU_STATE_DIR}/secrets/initial-credentials.txt"; printf '\n'
  printf '  PROD et DEV : sélecteur de connexion. STAGING conserve sa protection.\n'
  printf '  Aucun mot de passe ni jeton n’est affiché par ce menu.\n'
}
menu_confirm() {
  local answer
  menu_read answer 'Saisissez OUI pour confirmer, ou Entrée pour annuler :'
  [[ "$answer" == OUI ]]
}
menu_export_ca() {
  local script
  menu_require_instance || return 0
  script="$(menu_tool tempo-export-ca.sh)" || return 0
  menu_notice 'Le certificat PUBLIC de ce serveur sera contrôlé, avec la page où les postes le téléchargent.'
  printf '  Aucune clé privée n’est affichée ni déplacée.\n'
  if menu_confirm; then menu_run_noninteractive "$script" --state-dir "$MENU_STATE_DIR"; else menu_notice 'Export annulé.'; fi
}
menu_backup() {
  local script
  menu_require_instance || return 0
  script="$(menu_tool tempo-backup.sh)" || return 0
  menu_notice 'Un nouveau lot privé sera créé dans le répertoire backups de cette instance.'
  printf '  Les services Tempo seront brièvement suspendus, puis repris par l’outil.\n'
  printf '  La sauvegarde contient des données et secrets : gardez-la privée.\n'
  if menu_confirm; then menu_run_noninteractive "$script" --state-dir "$MENU_STATE_DIR"; else menu_notice 'Sauvegarde annulée.'; fi
}
menu_choose_state() {
  local answer
  while true; do
    menu_read answer 'Répertoire absolu de l’instance (Entrée pour conserver) :'
    [[ -n "$answer" ]] || return 0
    if menu_valid_state "$answer"; then MENU_STATE_DIR="$answer"; return 0; fi
  done
}
menu_help() {
  printf '\n  %sBIEN DÉMARRER%s\n' "$MENU_BOLD" "$MENU_RESET"
  printf '%s\n' \
    '  1. Préparez un serveur ou une VM Debian/Ubuntu, avec sudo.' \
    '  2. Choisissez « Installer » : l’assistant vérifie les paramètres,' \
    '     puis demande OUI avant l’installation des dépendances et de Tempo.' \
    '  3. Ouvrez l’adresse affichée dans un navigateur : au premier lancement,' \
    '     Tempo demande le code d’installation puis crée votre organisation' \
    '     et votre compte administrateur.' \
    '  4. Sur chaque poste, installez une fois le certificat du serveur :' \
    '     la page http://ADRESSE/certificat le donne, avec la marche à suivre.' \
    '  5. Une relance conserve configuration, comptes, sessions et données.' \
    '' \
    '  Ce menu n’effectue aucune remise à zéro ni mise à jour implicite.' \
    '  Restauration et mise à jour : suivez le guide livré avec votre pack.'
  printf '\n  Guide : '; menu_text "${MENU_PACK_ROOT}/docs/deployment/linux/README.md"; printf '\n'
}
menu_draw() {
  printf '\n  %s%sT E M P O%s\n' "$MENU_BOLD" "$MENU_CYAN" "$MENU_RESET"
  printf '  Votre espace de congés · Installation et gestion locale\n'
  menu_line
  printf '  Instance : '; menu_text "$MENU_STATE_DIR"; printf '\n'
  if [[ -f "${MENU_STATE_DIR}/instance.json" ]]; then
    printf '  État détecté · choisissez Santé pour vérifier les services\n'
  else
    printf '  Nouvelle installation ou reprise avant création de l’état\n'
  fi
  menu_line
  printf '  %s1%s  Installer / reprendre l’installation\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s2%s  Vérifier la santé de Tempo\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s3%s  Afficher les accès et les chemins utiles\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s4%s  Certificat à installer sur les postes\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s5%s  Créer une sauvegarde privée\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s6%s  Aide et étapes d’installation\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s7%s  Choisir le répertoire d’une instance\n' "$MENU_CYAN" "$MENU_RESET"
  printf '  %s0%s  Quitter\n' "$MENU_CYAN" "$MENU_RESET"
  menu_line
}
menu_main() {
  local choice
  while true; do
    menu_draw
    menu_read choice 'Votre choix [0–7] :'
    case "$choice" in
      1) menu_install ;;
      2) menu_health; menu_pause ;;
      3) menu_access; menu_pause ;;
      4) menu_export_ca; menu_pause ;;
      5) menu_backup; menu_pause ;;
      6) menu_help; menu_pause ;;
      7) menu_choose_state ;;
      0|q|Q) printf '\n  À bientôt.\n'; return 0 ;;
      *) menu_notice 'Choix invalide. Saisissez un numéro de 0 à 7.' ;;
    esac
  done
}
