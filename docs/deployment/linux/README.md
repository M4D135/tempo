# Livrer Tempo sur Linux

Le binaire `tempo` assure la fabrication, la vérification et le pilotage des instances. Le lanceur est un exécutable Linux contenant le paquet de la révision choisie. Le paquet conserve les définitions Compose, les modèles Caddy, les entrées de compilation, les migrations SQL et les ressources de Tempo.

Après extraction, retrouver ce fichier et les trois documents suivants dans `docs/deployment/linux/`.

- [Guide illustré du lanceur connecté Linux amd64](Tempo-guide-de-deploiement.pdf)
- [Installer et exploiter une instance](INSTALLATION.md)
- [Préparer une livraison hors ligne](HORS-LIGNE.md)

Dans le dépôt complet, les procédures des autres modes figurent dans `deploy/services/README.md` et `docs/deployment.md`. Pour une instance sur un moteur de conteneurs géré par la plateforme, choisir le pack de services et son guide d’administration.

## Construire

Construire le binaire pour l’architecture Linux cible depuis la révision à livrer. Utiliser un exécutable compatible avec la libc de la machine ou une compilation statique. La cible WebAssembly doit être disponible pendant la compilation. L’outil de préparation peut fonctionner sur un autre système Unix. La commande exige un exécutable ELF amd64 ou arm64 dont l’empreinte embarquée correspond aux sources du commit demandé.

Dans les commandes ci-dessous, les noms en majuscules désignent les chemins choisis par la personne qui prépare le paquet. Utiliser des destinations neuves.

```console
tempo linux source
tempo linux package build REVISION EXECUTABLE_LINUX SORTIE
tempo linux package verify ARCHIVE
tempo linux package installer-sh ARCHIVE EXECUTABLE_LINUX SORTIE
tempo linux package installer ARCHIVE EXECUTABLE_LINUX SORTIE
tempo linux package inspect-installer LANCEUR --verify
tempo linux package inspect-installer LANCEUR --extract CONTROLE
tempo linux release verify CONTROLE
```

`installer-sh` produit le fichier `tempo-installer-linux-…-amd64.sh` ou son équivalent arm64 avec un fichier `.sha256`. Le script POSIX contrôle la plateforme, extrait l’exécutable dans un dossier privé temporaire, vérifie ses octets et lui transmet les arguments. Le même programme Rust gère les deux formats. `installer` produit directement le fichier ELF pour les sites qui le préfèrent. La commande `inspect-installer` s’applique au fichier ELF. Vérifier le script sur sa cible avec `--verify-bundle`.

Le contrôle recalcule les empreintes des fichiers, vérifie les chemins, l’architecture, le lanceur et les références d’images. La somme jointe détecte une modification du fichier. Pour vérifier la provenance, obtenir la révision et les sommes attendues par un canal de confiance distinct. Conserver la version antérieure, son reçu et les sauvegardes nécessaires au retour arrière.

## Exploitation et limites

Une livraison connectée requiert un hôte Linux et un moteur Docker local compatible avec Compose. Les références du fichier `deploy/linux/images.lock` doivent correspondre à la recette Docker. Les environnements DEV, STAGING et PROD ont des comptes et des bases distincts. L’initialisation des rôles et les migrations passent par les commandes Rust `linux db-init` et `linux db-migrate` dans les services prévus.

`tempo linux source` indique l’empreinte des sources embarquées dans l’exécutable. Pour identifier la livraison complète, relever aussi `sourceSha`, `version` et `architecture` dans le manifeste vérifié du paquet. Remettre ensemble le lanceur, sa somme et la documentation issue du même paquet.

Avant remise, comparer la copie extraite du guide et les trois fichiers Markdown avec les sources de la révision choisie. Sur un site pilote contrôlé, vérifier les certificats, le premier compte, le calendrier, le redémarrage, les minuteurs et la restauration d’un point de reprise. Pour une instance existante, tester la mise à jour et vérifier les conditions de retour de la [procédure d’exploitation](INSTALLATION.md).
