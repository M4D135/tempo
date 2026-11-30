# Installer Tempo sur un serveur sans Internet

Un seul fichier, une seule commande, aucune question. Le fichier ne télécharge
rien : Tempo, sa base de données, le proxy HTTPS et Docker sont dedans. Il
s'installe sur un **Ubuntu Server ou un Debian** tout juste installé, relié au
seul réseau local.

## Deux supports pour l’équipe infrastructure

Les deux formats contiennent le même installateur hors ligne, les douze tâches
planifiées, une fiche d’une page (`LIRE.pdf`) et le guide illustré
(`support/Guide-technique.pdf`). Une seule des deux procédures suffit.

**Archive.** Copiez `Tempo.tar.gz` dans le dossier personnel du compte qui
installera Tempo sur la VM, puis lancez depuis sa console :

```bash
tar -xzf ~/Tempo.tar.gz -C ~ && sudo bash ~/Tempo-kit/installer
```

**DVD virtuel.** Connectez `Tempo-VM.iso` au lecteur CD/DVD de la VM déjà
démarrée sur son disque Linux. Depuis sa console, lancez :

```bash
sudo mount --mkdir -rL TEMPO /mnt/tempo && sudo bash /mnt/tempo/installer
```

Si le DVD est déjà monté dans `/mnt/tempo`, relancez `sudo bash /mnt/tempo/installer`.
Quand la console affiche **TEMPO EST PRÊT**, passez sur un poste du réseau.
Suivez la page du certificat, puis ouvrez le lien privé de première
installation pour créer l’organisation et son administrateur.

Pour produire les deux supports sur Linux, passez à
`scripts/build-linux-install-media.sh` l’installateur avec son .sha256 adjacent,
la fiche PDF, le guide PDF et le chemin d’un nouveau dossier de livraison.

## Installer

1. Copiez le fichier `tempo-installer-hors-ligne-<version>-amd64.sh` sur le
   serveur (clé USB, ou `scp` depuis un poste du réseau).
2. Sur le serveur, lancez-le :

   ```bash
   sudo bash tempo-installer-hors-ligne-*.sh
   ```

3. Ouvrez, depuis un poste du réseau, **le lien affiché à la fin**. Tempo vous
   demande le nom de votre organisation, puis votre adresse email et le mot de
   passe de votre choix : c'est votre compte administrateur.

C'est tout. L'installation dure quelques minutes et ne pose aucune question.
Ensuite, l'adresse du serveur ouvre directement la page de connexion.

Le navigateur signale d'abord un certificat inconnu : c'est celui de votre
serveur, acceptez-le, puis installez-le une fois sur chaque poste depuis la page
`http://<adresse du serveur>/certificat` (voir plus bas).

Tempo dans une **machine virtuelle derrière son PC** (réseau NAT de
virt-manager, VirtualBox, VMware…) : la fin de l'installation le dit et donne la
commande à lancer sur ce PC (voir « Serveur dans une machine virtuelle »).

## Ce qu'il faut au serveur

- **Ubuntu Server 26.04 ou 24.04, Debian 13 ou 12**, sur processeur Intel ou AMD
  64 bits (amd64), installé depuis l'ISO ou une image cloud, dans la langue de
  votre choix ; une installation minimale suffit ;
- 6 Go de disque libres avant d'y copier le fichier (10 Go conseillés, pour
  les sauvegardes) ;
- 2 Go de mémoire au minimum (4 Go conseillés) ;
- les ports 80 et 443 libres ;
- de préférence une **adresse fixe** sur le réseau local : c'est celle que
  l'on donne aux personnes. Tempo répond cependant par toutes les adresses du
  serveur, et si l'une change (bail DHCP, autre réseau), son certificat suit
  dans la minute. Si l'adresse vient d'un DHCP, l'installateur le signale :
  réservez-la dans votre routeur ;
- une **heure juste** : sans Internet, le serveur ne peut pas la demander aux
  serveurs de temps publics. Une VM la tient de son hyperviseur ; sinon,
  indiquez-lui un serveur de temps de votre réseau.

L'installateur contrôle la place, la mémoire et les ports avant de rien
changer, et s'arrête avec un message clair si l'un d'eux manque.

Si Docker est déjà installé et qu’OpenSSL manque, le lanceur installe OpenSSL
depuis le dépôt de paquets de la distribution embarqué dans le fichier.

Sur un Debian sans `sudo`, lancez le fichier en root :
`su -c 'bash tempo-installer-hors-ligne-*.sh'`.

## Relancer le fichier

Relancer le même fichier ne réinitialise rien : il reprend une installation
interrompue, ou réaffiche le lien si tout est déjà en place.

**Mettre à jour** : supprimez l'ancien fichier du serveur, copiez celui de la
nouvelle version et lancez-le de la même façon. Il reconnaît l'instance
installée, la sauvegarde, vérifie que cette sauvegarde se restaure, puis
seulement met à jour. Un fichier plus ancien que l'instance est refusé.

Une instance du 25 novembre 2026 passe à cette occasion au proxy « toute
adresse » décrit plus bas. Son autorité locale reste la même (celle que le
proxy avait créée) : un poste qui faisait déjà confiance au serveur n'a rien à
refaire.
Un `Caddyfile` retouché à la main est mis de côté dans
`/var/lib/tempo-linux/caddy/Caddyfile.avant-toute-adresse`.

Une instance installée avec un pack antérieur au 25 novembre 2026 (installateur
léger du 2 novembre) ne connaît pas la mise à jour hors ligne : le fichier
s'arrête en le disant, sans rien modifier. Elle se met à jour avec son propre
outil, qui reconstruit l'image et demande donc Internet, lancé par le chemin
réel du pack et non par le lien `current-package` (son outil de release restait
muet derrière ce lien). Cette marche à suivre n'a pas été éprouvée sur une
instance du 2 novembre :

```bash
sudo bash tempo-installer-hors-ligne-<version>-amd64.sh --extract-to /var/tmp/tempo-maj
PACK="$(sudo readlink -f /var/lib/tempo-linux/current-package)"
sudo "$PACK/deploy/linux/bin/tempo-update.sh" --state-dir /var/lib/tempo-linux --package /var/tmp/tempo-maj/tempo
sudo rm -rf /var/tmp/tempo-maj
```

## Gérer le serveur

```bash
sudo /var/lib/tempo-linux/current-package/install-tempo.sh --menu
```

Le menu vérifie la santé de Tempo, rappelle son adresse, crée une sauvegarde et
exporte le certificat. Il se lance depuis le pack installé : le gros fichier
d'installation peut être supprimé du serveur. Docker est activé au démarrage du
serveur et Tempo reprend seul après un redémarrage. Les commandes directes sont
dans le [guide d'exploitation](README.md).

Code d'installation perdu avant d'avoir créé le compte :

```bash
sudo cat /var/lib/tempo-linux/secrets/first-run-code.txt
```

## Tâches planifiées de production

L’installation standard programme et vérifie automatiquement les douze minuteurs
systemd de la VM. Les dix traitements métier, la sauvegarde locale et son test de
restauration prennent leur première échéance selon le calendrier livré. Aucune
commande supplémentaire n’est nécessaire après l’installation.

Pour lire les états, utilisez la console de la VM. Une tâche programmée affiche
`oui`, `enabled` et `active`.

```bash
sudo bash ./tempo-installer-hors-ligne-*.sh --taches --etat
```

Une relance rétablit les tâches enregistrées et respecte les suspensions
volontaires. Une ancienne instance sans sélection reçoit automatiquement les
douze tâches à la mise à jour. Pour réactiver les douze après des suspensions,
utilisez `--taches --tout-activer`. Le menu `--taches` permet d’ajuster une tâche.

L’envoi des courriels utilise le SMTP configuré. La sauvegarde locale suspend
brièvement les services. Le contrôle de restauration utilise une copie isolée.

Dans la version applicative 0b7b34f, le pilotage Web de `/admin/taches` utilise
le gestionnaire du VPS. Sur la VM, la référence est le tableau de la commande
`--etat` et le journal de l’unité `.service` correspondante.

## Adresses du serveur

Tempo répond par **toute adresse et tout nom** qui mènent au serveur : ses
différentes cartes réseau, un nom DNS, l'adresse du PC hôte quand il passe par
un relais. Le lien HTTP redirige vers la même adresse en HTTPS, et le passage
de PROD à DEV ou STAGING reste sur l'adresse utilisée.

Seul le certificat du serveur nomme ces adresses. Il est émis par l'autorité
locale de l'instance pour les adresses du serveur, son nom de machine, les
adresses ou noms déclarés et ceux du PC hôte. Un service de suivi
(`tempo-adresses-<instance>.service`) le réémet quelques secondes après un
changement d'adresse ; les anciennes adresses restent couvertes, pour un
serveur qui va et vient entre deux réseaux. Le certificat vaut 397 jours et se
renouvelle seul un mois avant son terme ; les postes n'ont rien à refaire.

```bash
# adresses, certificat et suivi
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-adresses.sh
# déclarer un nom DNS ou l'adresse par laquelle les postes arrivent (NAT…)
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-adresses.sh --ajouter tempo.entreprise.fr
# retirer une déclaration ; tout remettre d'aplomb
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-adresses.sh --retirer tempo.entreprise.fr
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-adresses.sh --appliquer
```

## Ne plus voir l'avertissement de certificat

Le proxy utilise une autorité de certification propre à votre serveur. Sur
chaque poste, ouvrez une fois **`http://<adresse du serveur>/certificat`** :
la page donne le certificat **public** de l'autorité à télécharger, son
empreinte SHA-256, et la marche à suivre pour Windows, macOS, iPhone et iPad,
Android, Linux et Firefox. Comparez l'empreinte avec celle que donne le menu
de gestion du serveur (« Certificat à installer sur les postes »). La clé
privée de l'autorité reste sur le serveur, lisible par root seul, et n'entre
dans aucun conteneur.

Le même certificat public est dans
`/var/lib/tempo-linux/caddy/tempo-lan-root-ca.crt`, pour un déploiement par
stratégie de groupe ou par clé USB.

## Serveur dans une machine virtuelle derrière son PC

Une machine virtuelle placée sur le réseau privé de son hôte (NAT de
virt-manager, VirtualBox, VMware…) n'est joignable que depuis ce PC. Lancez
alors **le même fichier** sur le PC hôte, sous Linux, en lui donnant l'adresse
de la machine virtuelle :

```bash
sudo bash tempo-installer-hors-ligne-<version>-amd64.sh --relais 192.168.122.50
```

Le PC relaie ses ports 443 et 80 vers Tempo (service `tempo-relais`, ouvert
dans le pare-feu ufw ou firewalld s'il est actif). Il ne déchiffre rien et ne
détient aucune clé : il transmet l'adresse réelle de chaque poste et donne les
adresses du PC au serveur, qui les ajoute à son certificat dans la minute. Les
postes ouvrent Tempo par l'adresse du PC, y compris quand le PC change de
réseau. Le retirer : `sudo bash tempo-installer-hors-ligne-<version>-amd64.sh --relais-retirer`.
Ports déjà pris sur le PC : `--port-https N` et `--port-http N`.

Une machine virtuelle en pont (« bridge ») a sa propre adresse sur le réseau et
n'a pas besoin de relais. C'est la voie à suivre quand le PC hôte est sous
Windows ou macOS, où le relais ne s'installe pas : passez la carte de la
machine virtuelle en pont dans l'hyperviseur, Tempo suit sa nouvelle adresse.
À défaut, redirigez vers elle les ports 443 et 80 du PC (redirection de ports
de l'hyperviseur) et déclarez l'adresse du PC sur le serveur avec
`tempo-adresses.sh --ajouter <adresse du PC>` ; Tempo ne verra alors que
l'adresse de l'hyperviseur, pas celle des postes. Ni l'un ni l'autre n'a été
éprouvé sous Windows ou macOS.

## Réglages facultatifs

Rien n'est à régler dans le cas général. Au besoin :

| Option | Effet |
|---|---|
| `--lan-host ADRESSE` | adresse ou nom donné aux postes, si l'adresse détectée ne convient pas ; sur un serveur déjà installé, l'ajoute à ceux que couvre le certificat |
| `--https-port N`, `--http-port N` | ports publiés, si 443 ou 80 sont déjà pris |
| `--relais ADRESSE` | sur le PC hôte d'une machine virtuelle : relaie ses ports vers Tempo |
| `--relais-retirer` | retire ce relais |
| `--state-dir DOSSIER` | répertoire d'état (`/var/lib/tempo-linux` par défaut) |
| `--menu` | menu complet, à la place de l'installation sans question |
| `--verify-bundle` | vérifier le fichier sans rien installer |
| `--help` | rappel de ces options |

Le fichier se contrôle lui-même avant d'extraire quoi que ce soit (taille et
empreinte de sa charge). Pour contrôler aussi sa copie de bout en bout, le
fichier `.sha256` publié à côté de lui se vérifie avec
`sha256sum -c tempo-installer-hors-ligne-*.sh.sha256`.

L'assistant terminal et la ligne de commande détaillée existent toujours :

```bash
sudo bash tempo-installer-hors-ligne-<version>-amd64.sh --assistant
sudo bash tempo-installer-hors-ligne-<version>-amd64.sh \
  --non-interactive --state-dir /var/lib/tempo-linux \
  --lan-host 192.168.1.50 --lan-bind 0.0.0.0 --first-run-setup
```

Sans `--first-run-setup`, la ligne de commande crée elle-même l'administrateur
à partir de `--organization`, `--admin-email`, `--admin-first-name` et
`--admin-last-name`, et place son mot de passe initial dans
`/var/lib/tempo-linux/secrets/initial-credentials.txt`.

## Ce que contient le fichier

| Élément | Rôle |
|---|---|
| Pack Tempo vérifié | sources, outils d'installation et d'exploitation |
| Image Tempo | construite à la fabrication du fichier, depuis ces sources |
| PostgreSQL et Caddy | images épinglées par empreinte dans le pack |
| Docker Engine et Compose | paquets `.deb` et leurs dépendances pour Ubuntu 26.04 et 24.04, Debian 13 et 12, plus des binaires statiques de repli |
| Node | utilisé sur le serveur par les outils du pack |

Sur une autre version de Debian ou d'Ubuntu, l'installateur se replie sur les
binaires statiques ; `iptables` doit alors déjà être présent sur le serveur. Un
Docker déjà installé est utilisé tel quel.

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

## Sécurité de la première installation

- L'assistant n'existe que si l'installateur l'a ouvert sur une base vierge.
  Une instance déjà en service, ou une base restaurée, ne l'expose jamais.
- Il exige le code d'installation : huit lettres et chiffres, vérifiés par le
  serveur, dix essais au plus par quart d'heure et par adresse. Seule
  l'empreinte de ce code est en base ; le code reste dans un fichier lisible
  par `root` seul.
- Le lien affiché porte ce code après le `#` : cette partie de l'adresse reste
  dans le navigateur, elle n'est ni envoyée au serveur ni journalisée, et la
  page la retire de la barre d'adresse dès son ouverture.
- La création de l'organisation et du compte ferme l'assistant dans la même
  transaction. Deux validations simultanées ne créent qu'un compte ; le lien
  et le code ne servent plus.
- Le compte créé administre l'organisation ; il n'est pas super-administrateur.

## Ce qui a été éprouvé, et ce qui ne l'a pas été

Essais du 25 novembre 2026, sur des machines virtuelles KVM **amd64** neuves,
reliées à un réseau **sans route ni DNS vers Internet**, sans Docker ni Node au
départ. Le fichier est fabriqué sur une autre VM, connectée.

Serveurs installés **depuis l'ISO officielle**, sans réseau extérieur, en
français :

| Système | Lancement | Constaté |
|---|---|---|
| Ubuntu Server 26.04.1, profil par défaut de l'installateur, sudo avec mot de passe | `bash fichier.sh` en simple utilisateur : relance par sudo, mot de passe saisi | installé en 88 s |
| Debian 13.8, ISO « netinst » sans miroir : 257 paquets, ni sudo, ni curl, ni iptables | simple utilisateur : le fichier dit de passer par `su` ; puis vrai `su` avec mot de passe | installé en 87 s, Docker et iptables venus du fichier ; mise à jour en 73 s |

Ces essais ont révélé un défaut, corrigé depuis : sur un serveur installé en
français, l'installation s'arrêtait au rendu des fichiers de configuration
(« jetons non résolus »). Les outils imposent désormais leur propre locale
(C.UTF-8) ; la langue du serveur n'y change plus rien. L'installation Debian en
87 s date d'avant ce correctif, langue neutralisée à la main ; la mise à jour
qui a suivi s'est faite sans rien neutraliser.

Serveurs partis d'une **image cloud officielle** (locale C.UTF-8) :

| Système | Lancement | Constaté |
|---|---|---|
| Ubuntu Server 26.04.1 | `bash fichier.sh` en simple utilisateur : relance par sudo (ici sudo-rs) | installé en 91 s ; lien joué dans un vrai navigateur jusqu'à la connexion ; même fichier relancé (reprise, 33 s) ; menu depuis le pack installé ; redémarrage |
| Debian 13 | root, avec le `PATH` d'un `su` sans tiret (sans les dossiers `sbin`) | installé en 93 s ; lien collé dans un onglet déjà ouvert sur la page ; redémarrage ; menu |
| Ubuntu Server 24.04, instance de la version publiée le 25 novembre (`bbd1ced`) | fichier plus récent lancé sans option | mise à jour en 74 s : sauvegarde, restauration de contrôle, contrôle de santé ; le compte créé avant la mise à jour se connecte toujours |

Sur chaque installation : contrôle de santé complet (les trois environnements,
HTTPS vérifié contre l'autorité locale, routes internes fermées, identité
PROD ↔ DEV). Dans le navigateur : un lien portant un mauvais code est refusé,
le bon lien ouvre l'assistant sans rien saisir, le code quitte la barre
d'adresse et n'apparaît dans aucune adresse de requête, le compte créé se
connecte, puis le lien ne mène plus qu'à la page de connexion.

**Réseau d'un vrai serveur** : Ubuntu Server 26.04.1 installé depuis l'ISO,
adresse fixe, passerelle et serveur DNS déclarés mais muets — les paquets vers
Internet y disparaissent sans réponse, au lieu d'être refusés. L'installation
aboutit en 113 s, l'adresse retenue est celle de la route par défaut, aucune
étape ne reste bloquée. Une écoute de la passerelle a relevé tout ce que le
serveur tentait d'envoyer dehors : pendant l'installation, une seule sortie de
Tempo, la vérification de version que l'outil de migration (Prisma) fait à
chaque base, 4 s d'attente à chaque fois ; en usage, sur 60 pages et 2 898
requêtes, aucune. Cette vérification est désormais coupée dans l'image. Le
reste du trafic relevé vient du système lui-même, qui cherche l'heure.

**Fonctionnement sans Internet** : 300 pages de Tempo parcourues dans un
navigateur où toute requête vers un autre hôte que le serveur était bloquée et
comptée — 15 278 requêtes vers le serveur, aucune vers l'extérieur, aucune
erreur, polices chargées. Côté serveur, aucune tentative de sortie dans les
journaux des conteneurs. Les courriels, eux, ne partent que si un serveur SMTP
joignable est configuré, et les vacances scolaires embarquées vont jusqu'en
2028.

Les essais automatiques du dépôt jouent en plus, avec de fausses commandes
`ip`, `ss` et `df` : le choix de l'adresse (route par défaut, sinon première
vraie interface, jamais un pont Docker), le refus d'un port déjà pris, d'un
disque ou d'une mémoire insuffisants, la relance par sudo et le refus sans
sudo.

Le menu, l'assistant terminal et la ligne de commande détaillée ont été
éprouvés le même jour sur Ubuntu 24.04 et 26.04 et sur Debian 13 ; sur Ubuntu
22.04, absent du fichier, Docker s'installe par les binaires statiques.

Essais du 26 novembre 2026, mêmes conditions, sur les fichiers d'essai du proxy
« toute adresse » :

| Situation | Constaté |
|---|---|
| Ubuntu Server 26.04.1 installé depuis l'ISO en français, adresse fixe | installé en 136 s, contrôle de santé complet ; page `/certificat` et autorité téléchargée, même empreinte que sur le serveur ; HTTPS vérifié contre l'autorité ; le lien HTTP renvoie en HTTPS sur la même adresse |
| Seconde adresse ajoutée à ce serveur, puis changement de son adresse | certificat réémis et nouvelle adresse acceptée en 8 s environ, dans les deux cas ; les anciennes adresses restent couvertes |
| Ce serveur mis à jour par un fichier plus récent | 85 s, contrôle de santé complet |
| Instance de la version publiée le 25 novembre (`afbc1f3`), Ubuntu 24.04 en image cloud | mise à jour en 62 s après la vérification du fichier : sauvegarde, restauration de contrôle, santé ; autorité conservée, même empreinte ; proxy converti ; le compte d'avant se connecte ; une adresse ajoutée ensuite est acceptée en 6 s |
| Le premier serveur placé derrière un « PC » : VM Ubuntu 26.04.1 à deux cartes, réseau privé comme le NAT de libvirt | passerelle virtuelle reconnue, commande du relais affichée ; relais posé sur le PC en 6 s ; serveur averti dans la minute, adresse du PC ajoutée au certificat ; Tempo ouvert par l'adresse du PC, HTTPS vérifié, adresse réelle du poste transmise ; une adresse ajoutée au PC est acceptée en 49 s |

Dans un vrai navigateur — par l'adresse du serveur, par celle du PC et sur
l'instance mise à jour : la racine ouvre la page de connexion ; le modèle Excel
se télécharge ; une adresse invalide est signalée par son numéro de ligne
d'Excel et bloque la création ; l'aperçu lit un lien hypertexte et nomme les
rôles en français ; trois comptes sont créés, et l'un d'eux se connecte puis
doit remplacer son mot de passe provisoire.

Ces essais ont révélé trois défauts, corrigés depuis : le relais donnait aussi
au serveur l'adresse du PC sur le réseau privé de la machine virtuelle, qu'aucun
poste n'atteint ; le suivi des adresses était noté en échec à chaque arrêt
normal ; un serveur dont le relais venait d'être posé pouvait attendre 15 min
avant de s'en apercevoir.

Le fichier publié est accompagné d'un `VALIDATION.json` : il consigne les
essais joués sur ce fichier précis, refabriqué après ceux décrits ici.

Non éprouvé : un fichier **arm64** ; Debian 12 et Ubuntu 24.04 installés depuis
l'ISO (leurs paquets sont dans le fichier) ; un Docker installé par un autre
moyen que ce fichier ; une machine physique ; le relais sur un vrai PC hôte (le
banc l'imite par une VM à deux cartes) et sous Debian ; une machine virtuelle
derrière un PC sous Windows ou macOS ; les distributions hors Debian et Ubuntu,
que l'installateur refuse.
