#!/bin/sh
# Préparation locale sans privilèges, sans accès au moteur Docker ni au cluster.
set -eu
umask 077
erreur() { printf '%s\n' "$1" >&2; exit 1; }
usage() {
    echo 'Usage : ./preparer-si.sh prod|staging|dev https://tempo.exemple.fr [registre/tempo:version]'
    echo 'Travail local uniquement. Lancez le script depuis un dossier neuf accessible en écriture.'
    exit 2
}
[ "$#" -eq 2 ] || [ "$#" -eq 3 ] || usage
case "$1" in dev|staging|prod) ;; *) usage;; esac
case "$2" in https://?*) ;; *) usage;; esac
[ "$(uname -s):$(uname -m)" = Linux:x86_64 ] || erreur 'Un poste Linux amd64 est requis.'
base=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
archive="$base/Tempo-services-amd64.tar.gz"
destination="$PWD/Tempo-$1"
[ ! -e "$destination" ] && [ ! -L "$destination" ] || erreur 'Ce dossier existe déjà. Conservez-le et choisissez un répertoire neuf.'
[ -f "$archive" ] || erreur 'Placez l’archive des services à côté du script.'
printf '%s  %s\n' '4b1896344760ae6cb36c13e5ef42654902c53f0184618e2e067023b92ca570e0' "$archive" | sha256sum --status -c - || erreur 'L’empreinte du kit diffère. Installation arrêtée.'
travail=$(mktemp -d "$PWD/.tempo-preparation.XXXXXXXX")
trap 'rm -r -- "$travail"' EXIT
trap 'exit 1' HUP INT TERM
tar --no-same-owner -xzf "$archive" -C "$travail"
(
    cd "$travail/Tempo-services"
    sha256sum --status -c SHA256SUMS
    ./tempo services test-pack .
    if [ "$#" = 3 ]; then
        ./tempo services configure --pack . --env "$1" --url "$2" --image "$3" --dossier ../site
    else
        ./tempo services configure --pack . --env "$1" --url "$2" --dossier ../site
    fi
    for fichier in base.sql recette.sql compose.yaml nginx.conf kubernetes/00-config.yaml kubernetes/01-migration.yaml kubernetes/02-initialisation.yaml kubernetes/03-web.yaml; do
        test -s "../site/$fichier"
    done
    if [ "$1" = prod ]; then
        test -s ../site/kubernetes/04-taches.yaml
        test "$(wc -l <../site/taches.tsv)" -eq 11
    else
        test ! -e ../site/kubernetes/04-taches.yaml
        test ! -e ../site/taches.tsv
    fi
)
# La fiche SI peut être suivie depuis cette racine en gardant le kit intact.
for name in tempo images images.json RECETTE.md; do
    ln -s "Tempo-services/$name" "$travail/$name"
done
# GNU mv -Tn ne fusionne ni ne remplace un répertoire concurrent.
mv -Tn -- "$travail" "$destination"
[ ! -d "$travail" ] || erreur 'La destination a été créée entre-temps. Aucun écrasement.'
trap - EXIT
printf 'Configuration disponible dans %s/site\n' "$destination"
echo 'Aucun déploiement effectué. Choisissez un seul orchestrateur et confiez le raccordement des secrets au SI.'
