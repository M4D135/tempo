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
# Conserver toutes les dépendances du site même si le dossier est transféré seul.
joindre() {
    printf '%s  %s\n' "$1" "$base/$2" | sha256sum --status -c - || erreur 'Correctif absent ou modifié. Reprenez le dossier Services-SI complet.'
    cp "$base/$2" "$travail/site/$3$2"
}
if [ "$1" = prod ]; then
    joindre 612ee7960fbe8562d681d8910dbbb434092e37c29e24e1f83303ee9698344786 compose-sondes.yaml ''
    joindre 2c9c0ba9f5b42458d534099f561834dfeeba2b54d09ee2bffe574f656e30fb95 attente-base.yaml ''
    joindre 9b93008d5cbf1fd1f4e57cd889498579288fc0ba1c169aec5ca4cc8490c3c0c6 kustomization.yaml kubernetes/
    joindre c2e05ee053d57ba12295da0f2d77f4ede6f0d1b64fbf25a60ec5c7737e077a6d kubernetes-attente-base.json kubernetes/
    joindre 3148ef16e666d7a6b3e53caacb7eccfbdc11188a48c24b8790f28eb9d2c0c419 attente-taches.yaml kubernetes/
    mkdir "$travail/site/kubernetes/taches"
    mv "$travail/site/kubernetes/attente-taches.yaml" "$travail/site/kubernetes/taches/kustomization.yaml"
    cp "$travail/site/kubernetes/04-taches.yaml" "$travail/site/kubernetes/taches/"
else
    joindre 6ee5ec633ea4a861ef5eb6acf4752a32a745f18848c1d32e431248bf3602fb69 compose-sondes-hors-prod.yaml ''
fi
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
