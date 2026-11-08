#!/usr/bin/env bash
# tempo-install-wizard.sh — assistant d'installation Tempo en terminal français.
#
# Point d'entrée convivial de l'installateur pour une VM Debian ou Ubuntu
# EXISTANTE. L'utilisateur n'a besoin de connaître ni Docker, ni Compose :
# l'assistant pose les questions, valide chaque valeur avec les validateurs du
# pack, affiche un résumé, obtient une confirmation explicite, puis appelle le
# VRAI installateur (bin/install-tempo.sh) avec des arguments correctement
# quotés. Il ne duplique ni bootstrap, ni génération de secrets, ni migrations,
# ni Compose, et ne télécharge ni n'exécute aucun script distant.
#
# Utilisation normale (depuis l'archive extraite) :
#   sudo ./install-tempo.sh              # ouvre l'assistant
#   sudo ./install-tempo.sh --assistant  # idem, explicitement
#   sudo ./deploy/linux/bin/tempo-install-wizard.sh --state-dir /var/lib/tempo-linux
#
# Options :
#   --state-dir DIR       répertoire d'état proposé à l'avance (facultatif)
#   --pack-root DIR       racine du pack (défaut : racine de ce dépôt)
#   --assistant           accepté sans effet : ce script EST l'assistant
#   --help                affiche cette aide sans rien faire d'autre
#
# Sans terminal interactif, l'assistant refuse de lire et renvoie vers le mode
# sans interaction de install-tempo.sh : aucune attente indéfinie sur un pipe.
# Aucune question, aucune écriture et aucun appel d'apt, Docker ou Compose
# n'ont lieu avant la confirmation explicite « OUI ».
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"
# shellcheck source=../lib/install-wizard.sh
source "${HERE}/../lib/install-wizard.sh"

WIZ_PACK_ROOT="${TEMPO_PACK_ROOT:-$(cd "${HERE}/../../.." && pwd)}"

usage() { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while (( $# )); do
  case "$1" in
    --pack-root) WIZ_PACK_ROOT="${2:?}"; shift ;;
    --state-dir) WIZ_STATE_DIR="${2:?}"; shift ;;
    --assistant) : ;;
    --help|-h) usage ;;
    *) die "Option inconnue : $1 (voir --help)." ;;
  esac
  shift
done

[[ -d "$WIZ_PACK_ROOT" ]] || die "Répertoire de pack introuvable : ${WIZ_PACK_ROOT}"
WIZ_PACK_ROOT="$(cd "$WIZ_PACK_ROOT" && pwd -P)"

# Jamais de lecture bloquante hors terminal : un script ou un CI doit rester
# sur la CLI existante, il n'a rien à attendre d'un clavier absent.
if [[ ! -t 0 ]]; then
  die "Aucun terminal interactif détecté : l'assistant refuse de lire sans clavier. Pour un script ou une automatisation, utilisez install-tempo.sh --non-interactive avec ses options (voir --help)."
fi

# Ctrl-C ou TERM : sortie propre, installateur jamais relancé par l'assistant.
# Le message rendu dépend de l'étape réellement atteinte : avant la confirmation,
# rien n'a été touché ; après le lancement de l'installateur, l'hôte est peut-être
# partiel et la procédure de relance s'affiche au lieu d'un déni générique.
trap 'wizard_interrupt INT' INT
trap 'wizard_interrupt TERM' TERM

wizard_heading "Assistant d'installation Tempo"
printf 'Cet assistant installe une instance Tempo locale sur CETTE machine Debian\n'
printf 'ou Ubuntu, dans Docker Compose, sans rien partager avec un serveur hébergé.\n'
printf "Il ne crée ni VM, ni DNS, ni pont réseau. Après votre confirmation, le\n"
printf "véritable installateur installe et démarre les paquets nécessaires, Docker\n"
printf "compris, et l'installation d'apt peut l'activer au démarrage de l'hôte.\n"
printf "L'assistant n'active aucun autre service de son propre chef ; la commande\n"
printf "qui active Docker au démarrage ne touche pas aux autres services.\n"
printf "Les mots de passe et jetons sont générés par l'installateur, jamais demandés ici.\n"

# Le mode (installation neuve ou relance) est décidé par le contenu réel du
# répertoire d'état, puis redécidé à chaque changement de répertoire : il n'est
# jamais figé à l'ouverture par les options reçues sur la ligne de commande.
wizard_apply_mode 0
wizard_prerequisites

if [[ "$WIZ_EXISTING_INSTANCE" == "1" ]]; then
  wizard_heading "Instance existante reconnue"
  printf "Un état d'instance est déjà présent dans %s.\n" "$WIZ_STATE_DIR"
  printf 'Le mode relance conserve comptes, sessions, secrets, données et configuration.\n'
  printf "Les paramètres affichés ci-dessous sont ceux réellement persistés dans cet état ;\n"
  printf "ils ne sont ni redemandés ni modifiés. Les gardes de version de\n"
  printf "l'installateur refuseront un pack différent. Aucune réinitialisation,\n"
  printf 'aucune rotation et aucune migration forcée ne seront tentées.\n'
else
  wizard_heading "Paramètres de la nouvelle instance"
  wizard_collect_new_install
fi

wizard_review_loop
wizard_confirm_install
wizard_build_args
wizard_run_installer
