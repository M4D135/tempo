# Installer Tempo sur un serveur sans Internet

Un seul fichier installe Tempo sur une machine **Debian ou Ubuntu** reliée au
seul réseau local. Il ne télécharge rien : le pack, l'image Tempo déjà
construite, PostgreSQL, le proxy HTTPS, Docker Engine et Compose sont dans le
fichier. Le compte administrateur se crée ensuite **dans Tempo**, au premier
lancement.

## 1. Copier le fichier sur le serveur

Deux fichiers, à garder ensemble :

- `tempo-installer-hors-ligne-<version>-amd64.sh` (environ 1 Go) ;
- `tempo-installer-hors-ligne-<version>-amd64.sh.sha256`.

Depuis un poste du réseau local (remplacer l'utilisateur et l'adresse), ou par
clé USB :

```bash
scp tempo-installer-hors-ligne-*.sh tempo-installer-hors-ligne-*.sh.sha256 UTILISATEUR@IP_DU_SERVEUR:
```

Prévoir sur le serveur : un compte avec `sudo`, une adresse IP fixe sur le
réseau local, les ports 80 et 443 libres, 10 Go de disque libres et 3 Go de
mémoire (4 Go conseillés).

## 2. Vérifier et lancer

Dans un terminal du serveur :

```bash
sha256sum -c tempo-installer-hors-ligne-*.sh.sha256 && sudo bash tempo-installer-hors-ligne-*.sh
```

Ne continuez que si la vérification affiche **OK** ou **Réussi**. Le menu
s'ouvre : choisissez **1 — Installer / reprendre**. L'assistant demande
seulement :

| Question | Réponse habituelle |
|---|---|
| Répertoire d'état | Entrée (`/var/lib/tempo-linux`) |
| Adresse servie aux postes | Entrée (l'adresse détectée du serveur) |
| Interface d'écoute | Entrée |
| Ports HTTPS et HTTP | Entrée (443 et 80) |

Relisez le résumé, puis saisissez `OUI`. L'installation dure quelques minutes.
Elle installe Docker depuis le fichier s'il est absent, charge les images,
crée les bases et démarre Tempo. Aucune question ne porte sur l'organisation
ou l'administrateur.

À la fin, l'installateur affiche l'adresse de Tempo et un **code
d'installation** de la forme `ABCD-EFGH-JKMN-PQRS`. Notez-le.

## 3. Créer le premier compte, dans le navigateur

Depuis un poste du réseau local, ouvrez l'adresse affichée, par exemple
`https://192.168.1.50`. Le navigateur signale un certificat inconnu tant que le
certificat du serveur n'est pas installé sur le poste (voir plus bas) :
acceptez l'exception pour cette première visite.

Tempo ouvre son assistant de première installation :

1. le **code d'installation** affiché par l'installateur ;
2. le **nom de votre organisation** et, si vous le souhaitez, la zone de
   vacances scolaires ;
3. votre **prénom, nom, adresse email et mot de passe** d'administrateur ;
4. une relecture, puis **Créer mon espace Tempo**.

Vous arrivez sur la page de connexion : connectez-vous avec l'adresse et le mot
de passe choisis. L'assistant est alors fermé pour de bon ; le code ne sert
plus.

Code perdu avant d'avoir créé le compte :

```bash
sudo cat /var/lib/tempo-linux/secrets/first-run-code.txt
```

## Faire confiance au HTTPS du serveur

Le proxy utilise une autorité de certification locale. Son certificat **public**
est à installer sur chaque poste client :

```bash
sudo install -m 0644 -o "$(id -u)" -g "$(id -g)" \
  /var/lib/tempo-linux/caddy/tempo-lan-root-ca.crt "$HOME/tempo-lan-root-ca.crt"
```

Copiez ce seul fichier vers le poste (`scp`, clé USB), puis importez-le dans le
magasin de certificats de confiance du poste. La clé privée ne quitte pas le
serveur.

## Vérifier, sauvegarder, redémarrer

Relancer le même fichier rouvre le menu : **2** vérifie la santé, **3** rappelle
l'adresse et les chemins utiles, **5** crée une sauvegarde privée. Docker est
activé au démarrage du serveur et les services Tempo reprennent seuls après un
redémarrage. Les commandes directes sont dans le
[guide d'exploitation](README.md).

## Mettre à jour sans Internet

Copiez le fichier de la nouvelle version sur le serveur, vérifiez son `.sha256`,
puis :

```bash
sudo bash tempo-installer-hors-ligne-<nouvelle-version>-amd64.sh --extract-to /var/tmp/tempo-maj
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-update.sh \
  --state-dir /var/lib/tempo-linux \
  --package /var/tmp/tempo-maj/tempo --offline-dir /var/tmp/tempo-maj/offline
sudo rm -rf /var/tmp/tempo-maj
```

La mise à jour garde ses règles : sauvegarde et restauration de contrôle avant
de toucher à l'instance, migrations additives seulement, changement de
PostgreSQL ou du proxy refusé (plan séparé).

Une instance installée avec un pack antérieur au 25 novembre 2026 doit lancer
ses outils par le chemin réel du pack, pas par le lien `current-package` : son
outil de release restait muet derrière ce lien, et la mise à jour s'arrêtait
sur « Exécutez la mise à jour depuis le pack actuellement installé ».

```bash
PACK="$(sudo readlink -f /var/lib/tempo-linux/current-package)"
sudo "$PACK/deploy/linux/bin/tempo-update.sh" --state-dir /var/lib/tempo-linux --package /chemin/du/nouveau/pack
```

## Ce que contient le fichier

| Élément | Rôle |
|---|---|
| Pack Tempo vérifié | sources, outils d'installation et d'exploitation |
| Image Tempo | construite à la fabrication du fichier, depuis ces sources |
| PostgreSQL et Caddy | images épinglées par empreinte dans le pack |
| Docker Engine et Compose | paquets `.deb` et leurs dépendances pour les distributions prévues, plus des binaires statiques de repli |
| Node | utilisé sur le serveur par les outils du pack |

Les distributions prévues à la fabrication reçoivent Docker par leurs paquets
(`apt`, dépôt local au fichier). Sur une autre version de Debian ou d'Ubuntu,
l'installateur se replie sur les binaires statiques ; `iptables` doit alors
déjà être présent sur le serveur. Un Docker déjà installé est utilisé tel quel.

Le fichier vaut pour **une architecture** (amd64 ou arm64) : celle de la machine
qui l'a fabriqué.

## Fabriquer le fichier

Sur une machine Linux **connectée**, de la même architecture que le serveur
cible, avec Docker, Python 3 et curl :

```bash
OUT_DIR=/chemin/livraisons ./scripts/build-linux-package.sh <SHA-complet>
OUT_DIR=/chemin/livraisons ./scripts/build-linux-offline-bundle.sh \
  /chemin/livraisons/tempo-linux-<version>.tar.gz
```

`--distros "ubuntu-24.04 ubuntu-26.04 debian-12 debian-13"` choisit les
distributions qui recevront Docker par paquets (c'est la liste par défaut).
La fabrication construit l'image Tempo, tire PostgreSQL et Caddy par leur
empreinte, télécharge Docker depuis `download.docker.com` et Compose depuis
ses publications officielles, puis assemble le fichier et son `.sha256`.

## Installation sans question (automatisation)

```bash
sudo bash tempo-installer-hors-ligne-<version>-amd64.sh \
  --non-interactive --state-dir /var/lib/tempo-linux \
  --lan-host 192.168.1.50 --lan-bind 0.0.0.0 --first-run-setup
```

`--first-run-setup` laisse la création du compte à l'assistant de Tempo. Sans
cette option, l'installateur crée lui-même l'administrateur à partir de
`--organization`, `--admin-email`, `--admin-first-name` et `--admin-last-name`,
et place son mot de passe initial dans
`/var/lib/tempo-linux/secrets/initial-credentials.txt`.

## Sécurité de la première installation

- L'assistant n'existe que si l'installateur l'a ouvert sur une base vierge.
  Une instance déjà en service, ou une base restaurée, ne l'expose jamais.
- Il exige le code d'installation. Seule l'empreinte de ce code est en base ;
  le code reste dans un fichier lisible par `root` seul.
- La création de l'organisation et du compte ferme l'assistant dans la même
  transaction. Deux validations simultanées ne créent qu'un compte.
- Le compte créé administre l'organisation ; il n'est pas super-administrateur,
  comme le compte que créait l'installateur.

## Ce qui a été éprouvé, et ce qui ne l'a pas été

Essais du 25 novembre 2026, sur des machines virtuelles KVM **amd64** neuves
(images cloud officielles), reliées à un réseau **sans route ni DNS vers
Internet**, sans Docker ni Node au départ. Le fichier a été fabriqué sur une
autre VM, connectée.

| Système | Docker installé par | Parcours |
|---|---|---|
| Ubuntu Server 24.04 | paquets du fichier | menu, assistant du navigateur, reprise, mise à jour hors ligne, redémarrage |
| Ubuntu Server 26.04 | paquets du fichier | menu, assistant du navigateur, redémarrage, sauvegarde |
| Debian 13 | paquets du fichier | ligne de commande sans question, assistant du navigateur |
| Ubuntu Server 22.04 | binaires statiques (version absente du fichier) | menu, redémarrage |

Sur chacune : contrôle de santé complet de l'installateur (les trois
environnements, HTTPS vérifié contre l'autorité locale, routes internes
fermées, identité PROD ↔ DEV). L'assistant de première installation a été joué
dans un vrai navigateur depuis un poste du réseau : refus d'un mauvais code,
création de l'organisation et du compte, connexion, fermeture de l'assistant,
puis connexion à l'environnement DEV avec le même compte.

Non éprouvé : un fichier **arm64** ; Debian 12 (ses paquets sont dans le
fichier, aucune VM ne l'a installé) ; un Docker déjà présent sur le serveur
avant l'installation ; une machine physique ; les distributions hors Debian et
Ubuntu, que l'installateur refuse.
