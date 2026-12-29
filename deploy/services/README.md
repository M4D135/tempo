# Tempo par services

Ce pack Linux amd64 est produit à partir de deux exports Docker ou du kit Linux hors ligne. Il sépare le web, les migrations, le premier démarrage et les traitements. La plateforme fournit le frontal HTTPS, la persistance, le coffre et les sauvegardes. Une image PostgreSQL autonome est aussi incluse pour Compose.

Le [mode opératoire](LISEZ-MOI.md) et la [fiche de recette](RECETTE.md) accompagnent la livraison. Le profil de production suffit. Les sites de test utilisent des identités locales et des ressources indépendantes. Ne pas pointer ces modèles vers une installation existante à identités partagées.

## Déployer sur Proxmox VE

Utiliser l’archive `Tempo-services-amd64.tar.gz`, son empreinte et le [guide PDF](../../docs/deployment/services/Tempo-guide-administration.pdf) de la même livraison. Le générateur Rust insère dans le mode opératoire de chaque archive la référence de son image et son numéro de révision. Exécuter les exemples depuis le guide extrait de cette archive. Les marqueurs du modèle du dépôt sont remplacés pendant la fabrication.

L’équipe infrastructure peut installer le projet sur sa VM Linux amd64 mutualisée avec Docker Compose, ou fournir un espace Kubernetes. L’équipe applicative utilise l’URL du site sans accès à la VM. Si la plateforme fournit uniquement des conteneurs LXC, préciser d’abord le moteur disponible et les règles de montage et de sauvegarde. Aucun modèle de conteneur LXC ou de VM Proxmox n’est fourni.

## Fabriquer depuis les exports Docker

Partir du [paquet Linux](../../docs/deployment/linux/README.md) amd64, accompagné de son fichier `.sha256`. Exporter les images avec Docker au format OCI contenant `index.json` et `manifest.json`. Le tag applicatif est `tempo-bundle/app:` suivi des 12 premiers caractères du commit. Le tag PostgreSQL est `tempo-pinned/postgres:` suivi des 64 caractères du digest du verrou. La dernière couche applicative doit installer le même exécutable Rust dans `/app/tempo` que le paquet Linux.

Dans un répertoire neuf `images`, placer les deux exports compressés, obtenus avec `docker save --platform linux/amd64` et gzip. Vérifier la provenance des images et les sommes avant la fabrication.

```sh
(cd images && sha256sum app.tar.gz postgres.tar.gz > SHA256SUMS)
tempo services build-images "$ARCHIVE_LINUX" images "$DESTINATION/Tempo-services" --guide "$GUIDE"
tempo services test-pack "$DESTINATION/Tempo-services"
```

L’outil dérive les deux références du paquet et contrôle les octets du binaire dans l’image. Il produit le dossier, l’archive `Tempo-services-amd64.tar.gz` et sa somme.

## Fabriquer depuis le kit hors ligne

Compiler le binaire Rust avec `cargo build --locked --release --bin tempo`. Le pack embarque le binaire Linux amd64. Sur une autre architecture, fournir ce binaire avec `--outil CHEMIN`. Préparer l’installateur hors ligne de la version, sa somme SHA-256 indépendante et le guide PDF correspondant. Depuis la racine du dépôt, définir INSTALLATEUR, EMPREINTE, GUIDE et DESTINATION sur le poste de fabrication. Choisir un répertoire de travail neuf et vide.

```sh
target/release/tempo services build "$INSTALLATEUR" "$EMPREINTE" "$DESTINATION/Tempo-services" --guide "$GUIDE"
target/release/tempo services test-pack "$DESTINATION/Tempo-services"
```

Le fabricant lit l’archive sans exécuter le lanceur. Il vérifie l’installateur, son contenu et les images, puis génère les calendriers à partir des définitions Rust. Fabriquer le pack et l’image avec la même révision. Il n’importe aucune variable du poste dans le pack. L’option --guide produit aussi l’archive et sa somme de contrôle à côté du répertoire.

Valider les manifestes émis avec Docker Compose et kubeconform. Compléter la recette sur une plateforme isolée avant la mise en service. Les exemples de registre et de nom DNS sont à adapter. Un contrôle de schéma ne valide pas le registre, les droits du cluster, la classe de stockage, le routage ou les certificats.

## Mettre à jour le PDF

Le [générateur Rust](../../rust/services/guide.rs) lit les dix chapitres du [guide](../../docs/deployment/services/guide.json). Par défaut, il utilise les polices Arial, Arial Bold, Courier New Bold et Trebuchet MS Bold du dossier de polices supplémentaires de macOS. Pour un autre poste, fournir les mêmes fichiers TTF avec `--polices DOSSIER`. L’option `--sortie CHEMIN.pdf` permet de préparer une copie pour relecture. Le générateur contrôle les marges, intègre les glyphes utilisés et crée les liens et signets du document.

```sh
cargo run --locked --bin tempo -- services guide
```

La [recette Linux de décembre](../../docs/deployment/services/RECETTE-LINUX.md) décrit la livraison historique. Une nouvelle recette sur la plateforme cible est nécessaire pour valider cette version.

## Compatibilité du kit livré à la révision 8db9043

Pour un SI limité aux conteneurs séparés, seul le kit de services est nécessaire. Transférez le [préparateur hors ligne](preparer-si-8db9043.sh) et les six fichiers YAML et JSON du [répertoire de compatibilité](8db9043/) dans le même dossier que le kit. Le script lit `Tempo-services-amd64.tar.gz` placé à côté de lui et vérifie l’empreinte de cette révision. Il fonctionne depuis un répertoire neuf sur Linux amd64 avec un compte ordinaire. Le lancement suivant prépare les deux jeux de manifestes sans action sur la plateforme.

```sh
sh /chemin/preparer-si-8db9043.sh prod https://tempo.exemple.fr
cd Tempo-prod
```

Utiliser le nom du site réel, puis suivre le circuit de déploiement du SI. Ne choisir qu’un orchestrateur. Les compléments propres au site sont copiés lors de la préparation. Le générateur Rust des versions ultérieures désactive déjà la sonde HTTP des services sans web et attend les connexions transitoirement indisponibles pour les deux processus permanents.

- Production, base externe. Utiliser `site/compose.yaml:site/compose-sondes.yaml:site/attente-base.yaml` dans `COMPOSE_FILE`.
- Production, PostgreSQL fourni. Intercaler `site/postgres.yaml` immédiatement après `site/compose.yaml`.
- Autres environnements. Utiliser seulement `compose-sondes-hors-prod.yaml` comme surcharge, après les fichiers de l’environnement.
- Kubernetes. Ne pas appliquer les surcharges Compose. Pour le web en production, une fois la configuration et la base prêtes, vérifier `kubectl kustomize site/kubernetes` puis utiliser `kubectl -n "$NS" apply -k site/kubernetes` dans le contexte approuvé. Le rendu doit contenir seulement le volume, le Deployment et le Service. La commande du conteneur web attend la base avant de lancer TEMPO. Une application directe de `03-web.yaml` remplace cette correction. En dehors de la production, conserver `03-web.yaml` sans Kustomize. La [note de reprise K3s](8db9043/K3s-reseau-isole.md) concerne uniquement le laboratoire sans passerelle.

Le complément de production `attente-base.yaml` réessaie un contrôle non destructif avant le web et le planificateur. Le diagnostic général de connexion de l’ancien binaire ne distingue pas un refus d’authentification d’une indisponibilité réseau. L’attente est bornée et le processus normal reste responsable du verdict final. Ne l’appliquez ni aux migrations ni aux tâches unitaires.

### Tâches Kubernetes du kit 8db9043

En production uniquement, une fois le site vérifié et le premier compte créé, comparer la configuration avec `cmp site/kubernetes/04-taches.yaml site/kubernetes/taches/04-taches.yaml`. Pour toute adaptation approuvée, synchroniser la copie avant le rendu. Vérifier `kubectl kustomize site/kubernetes/taches` puis utiliser `kubectl -n "$NS" apply -k site/kubernetes/taches` dans le contexte approuvé. Les dix CronJobs restent distincts. La recharge est suspendue par défaut. Pour les trois traitements à cinq minutes, le précontrôle sans écriture de la connexion peut attendre quatre fois trois secondes, en plus de la durée des contrôles. La commande initiale est ensuite exécutée une seule fois. La cadence, les délais de chaque Job, les droits et l’interdiction de chevauchement restent inchangés. L’application directe de `04-taches.yaml` retire ce complément. Préserver les adaptations du site lors des mises à jour.
