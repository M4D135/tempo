#!/bin/sh
# TEMPO 97819f3. Préparation locale sans privilèges, sans accès au moteur Docker ni au cluster.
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
printf '%s  %s\n' '0c3cad01e874c1837eb38f2ccf4257b69720f73169663496f4d2b5caf727f1a2' "$archive" | sha256sum --status -c - || erreur 'L’empreinte du kit diffère. Installation arrêtée.'
travail=$(mktemp -d "$PWD/.tempo-preparation.XXXXXXXX")
trap 'rm -r -- "$travail"' EXIT
trap 'exit 1' HUP INT TERM
tar --no-same-owner -xzf "$archive" -C "$travail"
(
    cd "$travail/Tempo-services"
    sha256sum --status -c SHA256SUMS
    grep -Eq '^[[:space:]]*"source":[[:space:]]*"97819f3c0002e8c2b746b3144e148d85cd8c0a95",?[[:space:]]*$' images.json || erreur 'La révision du kit diffère.'
    ./tempo services test-pack .
    if [ "$#" = 3 ]; then
        ./tempo services configure --pack . --env "$1" --url "$2" --image "$3" --dossier ../site
    else
        ./tempo services configure --pack . --env "$1" --url "$2" --dossier ../site
    fi
    for fichier in base.sql recette.sql compose.yaml postgres.yaml nginx.conf kubernetes/00-config.yaml kubernetes/01-migration.yaml kubernetes/02-initialisation.yaml kubernetes/03-web.yaml; do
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
# La protection des services permanents est native. Seules trois tâches
# Kubernetes bénéficient du précontrôle borné, sans rejouer le traitement.
if [ "$1" = prod ]; then
    dossier="$travail/site/kubernetes/taches"
    mkdir "$dossier"
    cp "$base/attente-taches.yaml" "$dossier/kustomization.yaml"
    printf '%s  %s\n' '6ba1d9b86b101961b4567a08c9b6f4a30eeda3187a3d9a7fb8a854e8c78d494d' "$dossier/kustomization.yaml" | sha256sum --status -c - || erreur 'Complément des tâches modifié. Reprenez le dossier Services-SI complet.'
    cp "$travail/site/kubernetes/04-taches.yaml" "$dossier/"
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
