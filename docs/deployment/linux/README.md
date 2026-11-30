# Tempo sur un Linux existant

Le pack installe une instance vierge, indépendante du VPS, sur Debian ou Ubuntu.
PostgreSQL, les trois processus Tempo et le proxy HTTPS local tournent dans
Docker Compose. Aucun jeu de données métier ni secret du VPS n'est inclus.
L’installation standard active les douze tâches planifiées de production.

Le pack ne crée aucune VM, image qcow2, configuration QEMU/KVM, bridge de
virtualisation, entrée DNS ou tunnel. Docker Compose crée son réseau interne
de type bridge. L'adresse LAN et le nom servi sont choisis à l'installation.

## Le plus simple : un fichier, un menu

Pour installer sur votre VM, suivez le
[guide simple en trois étapes](INSTALLATION.md) : fabrication du fichier, menu et accès LAN.
La version publiée en release est l'[installateur hors ligne](HORS-LIGNE.md),
qui embarque tout et ne demande pas Internet.

Le fichier autonome `tempo-installer-linux-<version>.sh` contient le pack complet.
Copiez-le sur votre VM avec son fichier `.sha256`, vérifiez l'empreinte du reçu
de livraison, puis lancez :

```bash
sha256sum -c tempo-installer-linux-<version>.sh.sha256
sudo bash tempo-installer-linux-<version>.sh
```

Le menu en français propose l'installation ou la reprise, l'état de santé,
les accès et les opérations disponibles pour l'instance. Entrez le numéro du
choix voulu ; `0` quitte. L'installation ouvre l'assistant de configuration
LAN et attend votre confirmation avant de modifier le système. Le menu
n'affiche jamais les mots de passe : il indique leur emplacement privé.

Le lanceur contrôle son contenu intégré, l'extrait dans un répertoire temporaire
privé et le supprime à la sortie. Il n'a besoin ni de Node ni de Python pour
s'ouvrir et ne télécharge pas de script distant. Avec ce fichier léger, la
construction des images et l'installation des dépendances manquantes
nécessitent Internet. Pour un serveur relié au seul réseau local, utilisez le
[fichier hors ligne](HORS-LIGNE.md) : il embarque Docker, les images et Tempo.
Conservez le fichier autonome pour reprendre une installation interrompue.
Le lanceur utilise les outils système Bash, tar, gzip, coreutils et `setsid`
(paquet util-linux), normalement présents sur Debian et Ubuntu. Il indique
explicitement un prérequis absent avant de lancer une opération.

Le premier compte administrateur se crée dans Tempo, au premier lancement :
l'assistant terminal ne demande ni organisation ni administrateur, et
l'installateur affiche le code d'installation que l'assistant de Tempo
réclamera. L'ancien parcours, où l'installateur crée lui-même l'administrateur,
reste disponible en ligne de commande (`--organization`, `--admin-email`…) et,
pour l'assistant terminal, par `TEMPO_WIZARD_ADMIN_SETUP=installer`.

`--menu --state-dir /chemin/instance` sélectionne une instance différente.
`--assistant` ouvre directement les questions de configuration ; le parcours
`--non-interactive` reste disponible pour l'automatisation. Dans une archive
déjà extraite, `sudo ./install-tempo.sh` ouvre le même menu.

## Construire et vérifier l'archive

Sur un poste de construction avec Git, Bash et Python 3 :

```bash
OUT_DIR=/chemin/livraisons ./scripts/build-linux-package.sh <SHA-complet>
```

Toutes les sources, y compris `deploy/linux/images.lock`, viennent du commit
précis demandé. Les fichiers modifiés ou non suivis du checkout ne sont pas
embarqués. Le commit doit déjà contenir le pack complet. Les dates, l'ordre des
fichiers, les propriétaires et l'en-tête gzip sont normalisés : reconstruire
ce commit avec ce constructeur produit la même archive. Aucun GNU tar n'est
nécessaire pour la fabriquer sur macOS.

Pour fabriquer ensuite le fichier autonome depuis cette archive exacte et
son empreinte adjacente :

```bash
OUT_DIR=/chemin/livraisons ./scripts/build-linux-installer.sh \
  /chemin/livraisons/tempo-linux-<version>.tar.gz
```

Le constructeur vérifie les octets contre le commit du manifeste. Le lanceur
vient lui aussi de cette archive, et la même entrée produit le même fichier
autonome. L'archive et le fichier autonome portent chacun leur empreinte.

L'archive contient `MANIFEST.json`, `SHA256SUMS.txt`, les sources et le point
d'entrée `install-tempo.sh`. Les images Node, PostgreSQL et Caddy sont épinglées
par digest ; les dépendances de l'application sont verrouillées par
`pnpm-lock.yaml`. Les versions des outils système installés par apt dépendent
du dépôt officiel disponible sur l'hôte et sont distinctes de ces images.

```bash
sha256sum -c tempo-linux-<version>.tar.gz.sha256
mkdir extraction-tempo
tar -xzf tempo-linux-<version>.tar.gz -C extraction-tempo
cd extraction-tempo/tempo
```

La vérification ci-dessous est **facultative** et n'est à faire que si Node est
déjà présent : l'installateur installe lui-même Node puis vérifie automatiquement
le pack avant de l'utiliser. Son absence ne bloque donc aucune installation.

```bash
node deploy/linux/bin/tempo-release.mjs verify .
```

L'empreinte externe, elle, **reste un prérequis** : elle doit être comparée à
celle du reçu de livraison obtenu par un canal de confiance. Les empreintes
détectent une corruption ; elles ne constituent pas une signature cryptographique
de l'éditeur. Le validateur refuse fichiers absents ou ajoutés, liens, chemins
sortants, doublons, références d'image mobiles et divergence entre manifeste et
verrou. Il n'affiche aucun secret.

## Installer

Exemple pour une **instance neuve** dans une VM Debian ou Ubuntu existante,
avec accès direct par IP, sans DNS. L'adresse de la VM doit déjà être joignable
depuis le Mac. Remplacer `VM_USER`, l'IP d'exemple et `NOUVELLE_ARCHIVE.tar.gz`
par l'utilisateur, l'adresse et le nom exact de la nouvelle archive validée.

Sur le Mac, dans le dossier contenant l'archive et son fichier `.sha256` :

```bash
VM_USER="VM_USER"
VM_IP="192.168.1.50"
NOUVELLE_ARCHIVE="NOUVELLE_ARCHIVE.tar.gz"
shasum -a 256 -c "${NOUVELLE_ARCHIVE}.sha256"
scp "$NOUVELLE_ARCHIVE" "${NOUVELLE_ARCHIVE}.sha256" "${VM_USER}@${VM_IP}:"
ssh "${VM_USER}@${VM_IP}"
```

Dans le terminal de la VM, reprendre le même nom d'archive et la même IP,
puis adapter l'organisation, le courriel et le nom de l'administrateur :

```bash
cd "$HOME"
NOUVELLE_ARCHIVE="NOUVELLE_ARCHIVE.tar.gz"
VM_IP="192.168.1.50"
sha256sum -c "${NOUVELLE_ARCHIVE}.sha256"
TEMPO_EXTRACTION="$(mktemp -d "$HOME/tempo-install.XXXXXX")"
tar -xzf "$NOUVELLE_ARCHIVE" -C "$TEMPO_EXTRACTION"
cd "$TEMPO_EXTRACTION/tempo"

sudo ./install-tempo.sh \
  --non-interactive \
  --state-dir /var/lib/tempo-linux \
  --lan-host "$VM_IP" --lan-bind "$VM_IP" \
  --https-port 443 --http-port 80 \
  --organization nova --admin-email admin@nova.lan \
  --admin-first-name Administrateur --admin-last-name Tempo
```

Une nouvelle archive ne remplace pas directement une instance existante.
La mise à jour applicative décrite plus bas refuse les changements de Caddy,
Compose ou de rendu : ils nécessitent un plan séparé, sans écraser l'état.

Le script peut également être lancé par un utilisateur disposant de sudo et
ayant accès à Docker ; le répertoire d'état doit lui être accessible. Il
installe les dépendances et Docker Engine/Compose manquants avec sudo si
nécessaire. `--skip-docker-install` refuse toute installation système.
`--non-interactive` échoue si une information nécessaire manque.

`--lan-host` doit être résolu vers l'hôte par les postes du LAN (ou être son
adresse IP). Le pack ne modifie pas leur résolution. `--lan-bind` détermine
l'interface d'écoute. Les ports sont configurables avec `--https-port` et
`--http-port`. Aucune base ni application ne publie directement de port.

L'installation construit l'image depuis les sources vérifiées, crée des secrets
uniques, migre les bases avec le rôle opérateur et applique les droits du rôle
runtime. Elle initialise une organisation vide et ses administrateurs, puis
contrôle l'identité partagée avant de publier le proxy. Les rôles runtime ne
reçoivent ni SUPERUSER, ni CREATEDB, ni CREATEROLE.

Les identifiants initiaux sont conservés dans
`<state-dir>/secrets/initial-credentials.txt` (0600). Les consulter localement,
puis changer les mots de passe par l'interface. Ne pas copier ce fichier dans
un journal ou dans les sources.

### Installer en terminal, sans connaître Docker

L'archive se lance aussi sans aucune option depuis un terminal :

```bash
sudo ./install-tempo.sh
```

Choisissez **Installer ou reprendre** dans le menu. Pour aller directement aux
questions, utilisez `sudo ./install-tempo.sh --assistant`, ou
`sudo ./deploy/linux/bin/tempo-install-wizard.sh`. L'assistant
pose alors les questions une par une, en français : répertoire d'état, adresse
servie aux postes du LAN, interface d'écoute, ports publiés, organisation, puis
courriel, prénom et nom de l'administrateur. Chaque réponse est refusée et
redemandée si elle est invalide, avec le message exact de la règle violée ; les
mêmes validateurs que l'installateur sont réutilisés, aucune règle n'est
affaiblie pour rendre la saisie plus confortable. La valeur proposée par un
simple Entrée est soumise au **même** validateur qu'une valeur tapée : une
proposition détectée à tort est refusée à son tour, jamais acceptée en silence.
Un `--state-dir` passé sur la ligne de commande est proposé à la question et
conservé si l'exploitant appuie sur Entrée.

Le prénom et le nom sont contrôlés **avant** toute mutation, même sur un hôte où
Node n'est pas encore installé — c'est l'assistant qui est chargé de l'amener.
L'assistant rejoue à l'identique le contrat du validateur d'état (lettres, accents
autorisés, espace, trait d'union et apostrophe à l'intérieur, 1 à 60 caractères ;
chiffres, signes et bordures refusés), en comparant les octets plutôt qu'en
s'appuyant sur une plage de lettres sensible à la locale. Quand Node est déjà
présent, c'est le validateur d'état lui-même qui tranche ; le contrôle local ne
fait que rendre la correction possible plus tôt.

Un résumé permet de relire et de corriger champ par champ. Rien n'est encore
écrit à ce stade. Les ports HTTP et HTTPS doivent rester distincts : si une
correction les aligne, l'assistant reprend le champ jusqu'à obtention d'une
paire valide, sans s'arrêter à une première tentative. L'installation ne démarre
qu'après la saisie explicite de `OUI` ; toute autre valeur, une fin d'entrée ou
Ctrl-C avant ce point arrêtent l'assistant sans avoir appelé l'installateur, et
il rend la main sans avoir touché à l'hôte.

Une fois confirmé, l'assistant appelle le véritable installateur
`deploy/linux/bin/install-tempo.sh` avec les options validées et
`--non-interactive`, pour qu'il ne re-pose aucune question. Il ne duplique ni le
bootstrap, ni la génération des secrets, ni les migrations, ni Compose : les
mots de passe et jetons restent produits par l'installateur seul, et aucun secret
n'apparaît dans la ligne de commande, dans une question ou à l'écran.

Après le lancement de l'installateur, une interruption n'est plus présentée comme
un sans-faute : l'assistant indique que l'installation est peut-être partielle,
demande de ne rien supprimer (répertoire d'état, volumes, images, paquets),
renvoie aux lignes affichées par l'installateur et rend la commande de relance.
La relance conserve comptes, sessions, secrets, données et configuration.

L'écran final rend les valeurs **réellement persistées** dans l'état d'instance,
non un souvenir de la saisie : adresse LAN avec le port personnalisé, commande de
contrôle de santé, emplacement privé des identifiants initiaux, commande d'export
de l'autorité de certification, copie du seul certificat public, et activation de
Docker au démarrage de l'hôte. Les chemins sont cités, y compris en présence
d'espaces ou d'apostrophes, pour que les commandes se collent telles quelles. Ces
commandes sont indiquées, pas exécutées.

Si une instance existe déjà dans le répertoire d'état, l'assistant annonce le
mode relance : les paramètres d'installation ne sont ni redemandés ni modifiés,
et aucune réinitialisation, rotation ou migration forcée n'est tentée. Ce mode
est redécidé à chaque changement de répertoire — viser un répertoire vide repasse
en installation neuve et fait saisir les paramètres manquants, viser un répertoire
déjà installé bascule en relance. Un état d'instance invalide est refusé avant
tout affichage, sans que le magasin de secrets soit ouvert.

Les options d'exploitant `--disposable-test` et `--skip-docker-install` ne sont
jamais proposées dans le parcours normal. Elles ne sont transmises que sur opt-in
explicite : `TEMPO_ALLOW_DISPOSABLE_TEST=1` avec un répertoire d'état suffixé
`_test` (garde du backend, inchangée) pour le profil jetable, et
`TEMPO_WIZARD_SKIP_DOCKER_INSTALL=1` pour refuser toute installation système.
Un profil imposé par l'opt-in est affiché fidèlement au résumé plutôt que caché.
Sous ce profil jetable, l'adresse servie, l'interface d'écoute et les deux ports
sont imposés par l'installateur : le menu de correction ne les propose pas et
refuse d'y toucher, pour n'afficher aucune valeur autre que celle réellement
utilisée. Seuls le répertoire d'état, l'organisation et l'administrateur restent
corrigibles.

Après un échec ou une interruption, la commande de relance rendue désigne un
installateur **réellement présent** : le paquet retenu par l'installation s'il a
déjà été sélectionné, sinon le pack source en cours. Elle n'invente jamais un
paquet que l'installateur n'a pas encore choisi, et reproduit les opt-in
d'exploitant déjà utilisés.

Sans terminal interactif — script, `ssh ... "commande"`, CI ou tube — l'assistant
refuse de lire et renvoie vers la CLI décrite plus haut, qui reste inchangée et
reste la voie à employer pour l'automatisation.

### Certificat HTTPS

Caddy utilise une autorité locale persistante. Exporter son certificat public :

```bash
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-export-ca.sh \
  --state-dir /var/lib/tempo-linux
sudo install -m 0644 -o "$(id -u)" -g "$(id -g)" \
  /var/lib/tempo-linux/caddy/tempo-lan-root-ca.crt \
  "$HOME/tempo-lan-root-ca.crt"
```

Le répertoire d'état est en `0700` : la copie ci-dessus rend seulement le
certificat public accessible à l'utilisateur SSH, sans ouvrir l'état ni ses
secrets. Sur le Mac, reprendre les valeurs de la VM :

```bash
VM_USER="VM_USER"
VM_IP="192.168.1.50"
mkdir -p "$HOME/Downloads/tempo-linux"
scp "${VM_USER}@${VM_IP}:tempo-lan-root-ca.crt" \
  "$HOME/Downloads/tempo-linux/tempo-lan-root-ca.crt"
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain \
  "$HOME/Downloads/tempo-linux/tempo-lan-root-ca.crt"
curl --fail --show-error \
  --cacert "$HOME/Downloads/tempo-linux/tempo-lan-root-ca.crt" \
  "https://${VM_IP}/api/health"
open "https://${VM_IP}/login"
```

Installer ce certificat de confiance sur chaque poste client. Sa clé privée
reste dans le volume Caddy, et les identifiants initiaux restent sur la VM.
Les cookies restent `Secure` et `HttpOnly`.

### Relancer et redémarrer

La même installation peut être relancée avec le même répertoire d'état :

```bash
sudo /var/lib/tempo-linux/current-package/install-tempo.sh \
  --non-interactive --state-dir /var/lib/tempo-linux
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-health.sh \
  --state-dir /var/lib/tempo-linux
```

L'état d'instance détermine les noms, adresses, volumes et secrets existants.
Une relance conserve ces valeurs et les mots de passe déjà changés ; elle
reprend les étapes d'initialisation incomplètes sous leurs gardes. Elle ne
réinitialise aucune base. Les volumes persistent indépendamment des
conteneurs, configurés `restart: unless-stopped` : Docker doit être démarré
au redémarrage de l'hôte. Un conteneur explicitement arrêté reste arrêté.

L'installateur peut démarrer un service Docker arrêté ; il ne l'active pas
lui-même au boot. Sur une VM utilisant systemd, après l'installation :

```bash
sudo systemctl enable --now docker.service
sudo systemctl is-enabled docker.service
sudo systemctl is-active docker.service
```

Ces commandes ne redémarrent pas un daemon déjà actif. Après un redémarrage
de la VM, relancer `tempo-health.sh` avec le même `--state-dir` pour vérifier
l'instance ; l'activation du service ne prouve pas à elle seule cette reprise.

Ne pas supprimer le répertoire d'état, les volumes, les sauvegardes ou les
images précédentes. Ne pas exécuter `docker system prune` ou `down -v` sur cette
instance. Une opération d'installation, mise à jour ou retour de code prend
`<state-dir>/.release-operation.lock`. Si un arrêt brutal laisse ce verrou,
vérifier d'abord qu'aucun processus propriétaire n'est actif, examiner le reçu
et rétablir un état cohérent avant de le retirer ; aucune reprise forcée n'est
implicite.

## Trois environnements et identité

PROD, DEV et STAGING utilisent trois bases et trois cookies de session. Le
sélecteur pose le cookie de routage `tempo_runtime` et ne change pas la base
d'un processus. PROD héberge le magasin d'identités ; DEV l'interroge avec un
jeton de lecture distinct du jeton d'écriture. L'administrateur DEV dédié
reste disponible. STAGING conserve son authentification locale et sa
protection Basic Auth. Les routes `/api/internal*` et `/demo` sont fermées
par le proxy public.

Le profil `--disposable-test` est réservé aux essais : opt-in
`TEMPO_ALLOW_DISPOSABLE_TEST=1`, répertoire suffixé `_test`, bases `_test`,
connexions loopback, `TEMPO_ENV=dev` et aucun port hôte publié. Il vérifie les
mêmes opérations d'installation et de cycle de vie, sans prétendre simuler
les modes de base PROD/STAGING sur ces noms de test.

## Sauvegarder et éprouver la restauration

Exécuter les outils du pack courant, dont le chemin est conservé après
installation :

```bash
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-backup.sh \
  --state-dir /var/lib/tempo-linux \
  --dest /var/lib/tempo-linux/backups/lot-1
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-restore.sh \
  --state-dir /var/lib/tempo-linux \
  --from /var/lib/tempo-linux/backups/lot-1 --disposable --env all
```

Le lot comprend les trois bases, les téléversements, l'état et les
configurations, ainsi que les volumes Caddy nécessaires à la continuité TLS.
Il contient donc des secrets : le conserver avec les mêmes restrictions que
le répertoire d'état, y compris lors d'une copie hors machine.

Le contrôle `--disposable --env all` restaure réellement les artefacts dans
des ressources temporaires bornées et vérifie leur intégrité. Il ne remplace
pas les données servies. Un lot est lié à son instance d'origine. Conserver
également les packs retenus et les images exactes des releases sauvegardées.

Une restauration réelle s'exécute avec `--env all`, sans `--disposable`.
Elle demande la confirmation explicite de l'instance, prend un point de retour
et garde les applications arrêtées pendant le remplacement cohérent. Une
restauration ancienne peut perdre les écritures intervenues depuis la
sauvegarde ; ce choix appartient à l'exploitant. En cas d'échec, lire le reçu
et laisser les services arrêtés jusqu'à résolution. Une migration de version
majeure PostgreSQL ou une rotation de ses identifiants nécessite un plan séparé.

## Mettre à jour et revenir en arrière

```bash
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-update.sh \
  --state-dir /var/lib/tempo-linux --package /paquets/nouvelle-version/tempo
```

La mise à jour applicative :

1. vérifie les sources du nouveau pack et conserve les deux packs dans
   `<state-dir>/releases/<sha>/pack` ;
2. vérifie la release courante, les migrations et leurs checksums dans chaque
   base ;
3. prend une sauvegarde complète et vérifie réellement sa restauration ;
4. construit l'image, arrête les écrivains et revérifie les migrations avant
   d'appliquer les nouvelles par le rôle opérateur ;
5. remplace atomiquement le bloc `release` de `instance.json`, régénère
   `compose.env`, redémarre et vérifie la santé et l'image réellement servie ;
6. écrit le reçu sous `<state-dir>/receipts/update-…/receipt.json` et sélectionne
   le pack courant.

Les changements PostgreSQL/Caddy, Compose, modèles d'environnement et rendu
sont refusés dans cette commande applicative et demandent un plan séparé.
Les nouvelles migrations sont limitées à du DDL additif conservateur. Les
réécritures de données, marqueurs destructifs, suppressions et changements de
type sont refusés ; une annotation SQL ne contourne pas cette garde.

**Retour de code sans modification de schéma :** si le reçu indique
`schemaChanged: false`, revenir à l'image précédente exacte avec :

```bash
sudo /var/lib/tempo-linux/current-package/deploy/linux/bin/tempo-rollback.sh \
  --state-dir /var/lib/tempo-linux \
  --receipt /var/lib/tempo-linux/receipts/update-<horodatage>-<sha>/receipt.json
```

Le retour prend lui aussi une sauvegarde avec restauration de contrôle. Il
refuse une autre instance, une autre release courante, une image manquante ou
modifiée, un reçu échoué et toute divergence des migrations. Il remet
atomiquement l'état de release, puis contrôle l'image et la santé servies.
Ne pas modifier `compose.env` à la main : ce fichier est dérivé de l'état.

**Si le schéma a changé, ou si une mise à jour échoue :** aucun downgrade SQL
ni retour de code automatique n'est tenté. Les services restent arrêtés en
cas d'échec après le début de mutation, avec le point de retour dans le reçu.
Planifier une restauration complète compatible à partir de ce lot, en tenant
compte des écritures potentiellement perdues. Un contrôle d'additivité ne
prouve pas à lui seul la compatibilité de l'ancien code.

## Validation et limites des preuves

Les contrôles unitaires d'archive vérifient reproductibilité, source exacte,
corruptions, liens et traversées de chemins, ainsi que les refus des migrations
incompatibles. Ils ne prouvent pas une installation réelle.

**L'assistant en terminal.** Ses parcours sont exercés dans un véritable
pseudo-terminal : questions, réponses invalides redemandées, valeur proposée
refusée à son tour, retour et correction d'un champ, ports tenus distincts après
des corrections répétées, annulation au menu, confirmation refusée, fin d'entrée,
Ctrl-C avant confirmation **et** après lancement de l'installateur, refus sans
terminal, arguments exactement transmis, bascule neuve/relance à chaque changement
de répertoire, relance rendue depuis les valeurs réellement persistées, état
invalide refusé sans lire de secret, noms validés sans Node, et transmission bornée
des options d'exploitant — champs réseau du profil jetable retirés du menu. Ces
tests appellent un installateur **factice**, qui enregistre les arguments reçus
sans rien installer : ils prouvent ce que l'assistant demande et transmet, jamais
qu'une installation réelle réussit.

Le pilote de terminal distingue lui-même quatre issues — fin normale, mort par
signal, fermeture du terminal et dépassement réel du délai — et n'envoie de signal
qu'après dépassement avéré, sur le seul groupe de processus qu'il a créé ; une
commande qui se termine normalement n'est jamais tuée ni annoncée comme un délai.
L'environnement de l'enfant passe par l'option du lancement, jamais par la ligne
de commande, où `ps` le rendrait lisible.

Le cycle réel conduit **par l'assistant** s'exécute dans le harnais
d'intégration sous double opt-in `RUN_LINUX_INSTALL_TESTS=1` et
`TEMPO_INSTALL_USE_WIZARD=1` : le point d'entrée réel de l'archive est piloté en
terminal à l'installation **et** à la relance, celle-ci repartant de l'état
persisté après le changement volontaire du mot de passe, sans reposer de question
d'administration ni de réseau, et avec les empreintes de bases, de sessions, de
secrets et de configuration comparées avant/après. L'installateur n'est remplacé
par rien, et les six scénarios du cycle (fixture loopback `*_test`, rôles bornés,
nettoyage possédé, reçus) restent ceux du même harnais. Sans ce second opt-in, le
cycle continue d'exercer la CLI telle quelle. Le reçu de validation livré avec
chaque archive précise le commit éprouvé, les scénarios exécutés et l'architecture
testée ; des tests unitaires seuls ne prouvent pas une installation réelle.

**Réellement éprouvé sur machine.** Un cycle complet a été exécuté par
l'exploitant sur **Ubuntu 24.04 ARM64 avec Docker déjà présent** : installation
réelle sans port publié et sous gardes, premières connexions hôte et DEV partagé,
relance sans rotation, recréation des conteneurs avec persistance et reconnexion,
sauvegarde/restauration effective des trois bases, des téléversements, de l'CA,
des configurations et des secrets puis reconnexion, **puis vraie mise à jour et
vrai retour arrière** — sauvegardes et restaurations de contrôle comprises,
72 migrations et checksums vérifiés dans chaque base, zéro port publié,
persistance égale et image de retour exacte. Reçus : `LINUX-CYCLE19-state.json`,
`LINUX-CYCLE19-UPDATE-ROLLBACK-PROOF.json` (sources privées `d23f8ff3…` puis
`fd03dd01…`, images `139b248b…` → `1527a76a…` → `139b248b…`). Ces exécutions sont
celles de l'exploitant sur sa machine ; l'agent qui a écrit ces outils n'a lancé
ni Docker ni SSH.

**Éprouvé partiellement.** Dans des conteneurs **Debian 12** et **Ubuntu 24.04
ARM64**, l'installateur a réellement installé les dépendances manquantes. Le
démarrage du daemon y était empêché par `policy-rc.d` : le démarrage automatique
du daemon au boot de l'hôte n'y a donc **pas** été prouvé.

**Non testé.** AMD64, `david-pc`, et toute machine virtuelle humaine. Une machine
inaccessible reste non testée, et un essai ARM64 ne vaut pas validation AMD64.

Les reçus de livraison doivent identifier le commit et l'image testés, l'OS,
l'architecture, le premier accès navigateur, la relance, la persistance après
redémarrage et la restauration effective. Le pack ne demande aucun nouveau DNS,
tunnel, VM ou bridge de virtualisation : ces éléments ne font pas partie de
l'installation et ne sont pas requis pour la valider.
