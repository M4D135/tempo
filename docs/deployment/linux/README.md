# Livrer Tempo sur Linux

Le binaire `tempo` assure la fabrication, la vérification et le pilotage des instances. Le lanceur est un exécutable Linux contenant le paquet de la révision choisie. Le paquet conserve les définitions Compose, les modèles Caddy, les entrées de compilation, les migrations SQL et les ressources de Tempo.

- [Guide illustré du lanceur connecté Linux amd64, révision f3cca39](Tempo-guide-de-deploiement.pdf)
- [Installer et exploiter une instance](INSTALLATION.md)
- [Préparer une livraison hors ligne](HORS-LIGNE.md)
- [Déployer par services](../../../deploy/services/README.md)
- [Administrer le VPS](../../deployment.md)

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

Les contrôles locaux couvrent la fabrication de l’archive, son extraction, sa cohérence et le rejet de modifications. Les tests de politique et de données utilisent des répertoires isolés, des flux en mémoire et une base jetable. Une recette sur Linux doit encore confirmer le démarrage réel, le réseau, les certificats, les minuteurs et la restauration dans la topologie retenue. Les procédures antérieures de la révision `07afb3b` concernent son ancien format de livraison.
