# Installer et entretenir Tempo sur Linux

Le [guide de déploiement illustré](Tempo-guide-de-deploiement.pdf) accompagne le lanceur connecté Linux amd64 de la révision `f3cca39`. Pour une autre livraison, utiliser son nom de fichier et son empreinte propres. Pour les services séparés, suivre le [guide d’administration](../services/Tempo-guide-administration.pdf).

## Vérifier le fichier .sh

Sur la machine Linux cible, placer le fichier reçu et sa somme dans un dossier neuf. Dans les commandes suivantes, remplacer NOM par le nom complet du fichier, extension comprise. Comparer d’abord le SHA-256 avec la valeur reçue par un canal indépendant.

```console
sha256sum -c NOM.sha256
sh ./NOM --verify-bundle
sh ./NOM --bundle-info
sh ./NOM --extract-to ./inspection
```

Utiliser le fichier local intact. Un copier-coller, une conversion de fins de ligne ou une lecture par l’entrée standard endommagerait la partie binaire. Prévoir les utilitaires GNU usuels, un répertoire `/tmp` autorisant l’exécution et de l’espace pour la décompression. Si `/tmp` est monté avec `noexec`, utiliser le lanceur ELF avec un répertoire temporaire privé adapté. Le lancement de `sh ./NOM --assistant` est réservé à la fenêtre d’installation. Le lanceur connecté requiert le réseau pour construire et charger les images. Pour un site déconnecté, suivre le [parcours hors ligne](HORS-LIGNE.md).

## Préparer l’installation

Définir avec l’équipe infrastructure la machine, l’architecture, l’adresse d’accès, les ports, les réseaux admis, le stockage privé et la destination des sauvegardes. Une installation effective modifie l’hôte et peut publier des services. L’exécuter uniquement dans la fenêtre validée par l’exploitant.

Vérifier la somme attendue du lanceur avant son exécution. Le lanceur offre les options `--verify-bundle`, `--bundle-info`, `--extract-to DOSSIER`, `--assistant` et `--menu`. Pour examiner les paramètres d’installation sur une copie extraite, utiliser le binaire de cette copie et un chemin d’état absolu.

```console
./tempo linux instance install --state-dir ETAT --lan-host NOM --first-run-setup --plan
```

Le mode plan ne procède pas à l’installation. Pour une installation guidée, utiliser l’assistant du lanceur. La première installation prépare le compte initial dans l’application. L’autre parcours permet à l’exploitant de fournir les paramètres de l’organisation et de son premier administrateur à l’installation. Conserver les preuves d’accès hors des journaux, de la ligne de commande et du dépôt.

## Contrôler le service

Une fois l’installation autorisée et réalisée, utiliser le même répertoire privé. Le répertoire par défaut du lanceur est `/var/lib/tempo-linux`.

| Commande après `tempo linux instance` | Contrôle |
| --- | --- |
| `validate --state-dir ETAT` | Cohérence du paquet et de l’état. |
| `health --state-dir ETAT` | État des services associés à cette instance. |
| `identity-check --phase all --state-dir ETAT` | Vérification des accès avant et après le proxy. |
| `certificate --state-dir ETAT` | Informations du certificat. Contrôler son empreinte avant de le faire approuver. |
| `addresses --state-dir ETAT` | Adresses déclarées et découvertes. |
| `jobs --state-dir ETAT --etat` | État des minuteurs sur l’hôte de production. |

Pour un changement d’adresse, contrôler le nom ou l’adresse IPv4 à ajouter avec `--ajouter` ou à retirer avec `--retirer`. L’application et la surveillance des changements sont des opérations distinctes. Sur une machine virtuelle, tout relais doit avoir sa propre autorisation réseau. Vérifier la cible, les interfaces exposées et le retrait du relais. Ne pas étendre le périmètre du certificat ou du pare-feu sans validation.

## Sauvegarder et restaurer

La commande `tempo linux instance backup --state-dir ETAT --dest DOSSIER` peut interrompre les applications pendant la sauvegarde. Prévoir une fenêtre dédiée. Conserver les archives de base et de volumes, leur manifeste et les empreintes dans un lieu privé. Contrôler le jeu sur une copie avant d’envisager une restauration réelle.

Le mode de restauration jetable est `restore --state-dir ETAT --from SAUVEGARDE --env ENVIRONNEMENT --disposable`. La restauration d’une vraie instance exige l’identifiant exact avec `--confirm-instance` et une autorisation de remplacement des données. Relever les empreintes avant et après, les trois états applicatifs et la présence des téléversements.

## Mise à jour et reprise

Consulter d’abord `update --state-dir ETAT --package ARCHIVE --plan`. Contrôler la révision source, les images disponibles, l’espace, l’historique SQL et la sauvegarde. Une activation interrompue laisse un journal. Conserver ce journal et le reçu. Pour étudier un retour applicatif, utiliser `rollback --state-dir ETAT --receipt RECU --plan`. Une incompatibilité de schéma nécessite une décision de restauration séparée. Ne jamais corriger manuellement le journal pour contourner un refus.
