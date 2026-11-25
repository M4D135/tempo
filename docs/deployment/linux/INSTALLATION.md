# Installer Tempo sur votre VM Linux

Un seul fichier ouvre un menu en français, puis installe une instance Tempo
vierge sur une machine **Debian ou Ubuntu existante**. Le pack ne crée pas la
VM et ne contient aucune donnée ni aucun secret du VPS.

> **Serveur sans accès Internet ?** Suivez le
> [guide d'installation hors ligne](HORS-LIGNE.md) : un fichier unique embarque
> Docker, les images et Tempo, et ne télécharge rien. Le guide ci-dessous décrit
> l'installateur léger, qui construit l'image sur la machine et a besoin
> d'Internet.

## 1. Télécharger et copier sur la VM

Connectez-vous à GitHub avec votre navigateur, puis ouvrez la
[version Linux du 2 novembre 2026](https://github.com/M4D135/tempo/releases/tag/linux-20261102T195315Z-82870df).
Le dépôt est privé : une connexion autorisée est nécessaire. Téléchargez ces
deux fichiers dans le même dossier :

- [installer-tempo.sh](https://github.com/M4D135/tempo/releases/download/linux-20261102T195315Z-82870df/installer-tempo.sh)
- [installer-tempo.sh.sha256](https://github.com/M4D135/tempo/releases/download/linux-20261102T195315Z-82870df/installer-tempo.sh.sha256)

Depuis ce dossier sur le Mac, remplacez les valeurs par votre utilisateur Linux
et l’adresse LAN de la VM :

```bash
VM_USER='UTILISATEUR_VM'
VM_IP='IP_VM'
shasum -a 256 -c installer-tempo.sh.sha256
scp installer-tempo.sh installer-tempo.sh.sha256 "${VM_USER}@${VM_IP}:"
ssh "${VM_USER}@${VM_IP}"
```

Prévoir un compte avec sudo, une adresse LAN stable, des ports libres et un
accès Internet pour télécharger les dépendances et les images. Bash, coreutils,
tar, gzip et util-linux (`setsid`) sont nécessaires pour ouvrir le lanceur ;
ils sont normalement présents sur Debian/Ubuntu. Les dépendances manquantes de
Tempo et Docker sont prises en charge par le moteur d’installation.

## 2. Vérifier et lancer le menu

Dans le terminal SSH de la VM :

```bash
cd "$HOME"
sha256sum -c installer-tempo.sh.sha256 && sudo bash installer-tempo.sh
```

Continuez uniquement si la vérification affiche **OK**. Il n’y a aucune archive
à extraire manuellement. Choisissez **1 — Installer / reprendre** : l’assistant
demande l’adresse LAN, l’interface d’écoute et les ports. Le répertoire d’état
proposé est `/var/lib/tempo-linux`. Relisez le résumé et saisissez `OUI` pour
lancer l’installation.

L’assistant ne demande ni organisation ni administrateur : à la fin,
l’installateur affiche un **code d’installation**, et Tempo ouvre son propre
assistant au premier lancement, dans le navigateur. Vous y saisissez ce code,
puis le nom de votre organisation et votre compte administrateur (adresse
email et mot de passe de votre choix).

| Choix | Action |
|---|---|
| **1** | Installer ou reprendre la version déjà installée |
| **2** | Vérifier la santé de Tempo |
| **3** | Afficher l’URL et les chemins utiles |
| **4** | Exporter le certificat **public** du LAN, après confirmation |
| **5** | Créer une sauvegarde privée, après confirmation ; les services sont brièvement suspendus |
| **6** | Afficher l’aide |
| **7** | Choisir le répertoire d’une autre instance |
| **0** | Quitter |

## 3. Accéder à Tempo depuis le LAN

Le choix **3** affiche l’URL exacte, par exemple
`https://192.168.1.50/login` ou `https://192.168.1.50:8443/login`.
Ouvrez-la depuis un poste du LAN. Si vous choisissez un nom plutôt qu’une IP,
ce nom doit déjà se résoudre vers la VM sur vos postes clients.

Au premier lancement, cette adresse ouvre l’assistant de première
installation. Le code demandé est celui affiché en fin d’installation ; pour le
relire, dans votre terminal privé :

```bash
sudo cat /var/lib/tempo-linux/secrets/first-run-code.txt
```

Une fois le premier compte créé, l’assistant se ferme et ce code ne sert plus.
Le menu n’affiche jamais de mot de passe ni ce code : il indique où les lire.
Les comptes techniques des environnements DEV et STAGING sont dans
`/var/lib/tempo-linux/secrets/initial-credentials.txt` ; ne partagez pas ce
fichier.

Pour faire confiance au HTTPS local, choisissez **4**, puis copiez uniquement
le certificat public. Sur la VM, avec le répertoire par défaut :

```bash
sudo install -m 0644 -o "$(id -u)" -g "$(id -g)" \
  /var/lib/tempo-linux/caddy/tempo-lan-root-ca.crt "$HOME/tempo-lan-root-ca.crt"
```

Dans un terminal du Mac :

```bash
VM_USER='UTILISATEUR_VM'
VM_IP='IP_VM'
scp "${VM_USER}@${VM_IP}:tempo-lan-root-ca.crt" "$HOME/Downloads/tempo-lan-root-ca.crt"
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain "$HOME/Downloads/tempo-lan-root-ca.crt"
```

La confiance doit être installée sur chaque poste client. La clé privée reste
sur la VM : ne copiez ni le volume Caddy ni le répertoire des secrets pour cette
opération.

## Reprendre et entretenir

Conservez `installer-tempo.sh`. Après une interruption, relancez le même
fichier, sélectionnez le même répertoire d’instance avec **7**, puis choisissez
**1**. Les comptes, sessions, paramètres et données sont conservés. L’extraction
temporaire est nettoyée à la sortie. Si vous avez changé le répertoire dans
l’assistant, sélectionnez ensuite cet emplacement avec **7** avant d’utiliser
les autres choix du menu.

Le menu n’effectue aucune mise à jour ni remise à zéro implicite. Les
sauvegardes contiennent des données et secrets : gardez-les privées. Les
procédures de restauration et de mise à jour sont dans le
[guide d’exploitation Linux](https://github.com/M4D135/tempo/blob/main/docs/deployment/linux/README.md), également conservé dans le pack
installé :

```text
/var/lib/tempo-linux/current-package/docs/deployment/linux/README.md
```

## Version et validation

Source exacte de l’installateur distribué :
`82870dfe8b6b33ad5788b4d6b22787f27bd9a50c`.

SHA256 de `installer-tempo.sh` :

```text
19ed9ff179f2e27a99cb8c4f33a853ea08a68617376e4696e54f4cd6a76e885d
```

Cette version a été installée sur une VM **Ubuntu Server 24.04 x86_64**, avec
2 vCPU, 3 Gio de mémoire, 4 Gio de swap et un disque de 40 Gio. La construction
de l’image conserve le contrôle TypeScript et accorde au compilateur le budget
mémoire nécessaire. Les cinq services ont repris automatiquement après le
redémarrage de la VM.

Les 162 tests ciblés du pack passent. Les contrôles sur la VM couvrent la
restauration avec comparaison du contenu de toutes les tables, la sauvegarde
complète de l’instance, le redémarrage, l’accès HTTPS depuis le LAN et une
connexion DEV par le navigateur. Le paquet et le fichier autonome ont été
reconstruits deux fois à l’identique. Le bilan joint à la release précise
la portée de ces essais. La [version précédente, éprouvée sur ARM64](https://github.com/M4D135/tempo/releases/tag/linux-20261026T091934Z-4b05189)
reste disponible.
