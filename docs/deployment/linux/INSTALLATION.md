# Installer et entretenir Tempo sur Linux

Le [guide illustré](Tempo-guide-de-deploiement.pdf) décrit le lanceur connecté Linux amd64. Vérifier l’architecture, la version et les empreintes **de la livraison reçue**. Les quatre fichiers de documentation du lanceur sont dans `docs/deployment/linux/` du paquet extrait. Pour un [support hors ligne](HORS-LIGNE.md), suivre sa procédure. Les services séparés et le VPS à proxy partagé disposent de leurs propres guides dans le dépôt.

## 1. Choisir le parcours

| Situation | Première opération |
| --- | --- |
| Machine neuve | Vérifier le fichier, simuler puis lancer l’assistant. |
| Installation interrompue | Conserver le répertoire privé et le lanceur de même révision. Contrôler l’état avant de reprendre dans le menu 1. |
| Instance existante à mettre à jour | Relever la version active, vérifier la sauvegarde et suivre la section 5 avec le nouveau paquet. |
| Incident après une mise à jour | Conserver le reçu et les journaux. Examiner les conditions de retour de la section 6. |

Confirmer la machine, le nom DNS ou l’adresse IPv4, le réseau autorisé, l’interface d’écoute et les ports HTTP et HTTPS (80 et 443 par défaut). Prévoir systemd, Docker et le module Compose ou l’installation autorisée du moteur. Prévoir 4 Go de mémoire et 10 Go libres, puis ajouter la place nécessaire aux images, à la compilation et aux copies de reprise. Le lanceur connecté utilise le réseau pour construire et charger les images. Pour le paquet amd64 statique, BuildKit copie dans l’image le binaire Rust contrôlé du paquet. Un paquet nécessitant un chargeur dynamique conserve la compilation dans Docker et son accès aux dépôts Rust.

## 2. Vérifier puis installer

Sur la cible Linux, placer le fichier reçu et sa somme dans un dossier privé. Dans les exemples, remplacer `NOM_COMPLET.sh` par le nom exact reçu et adapter `ETAT` au chemin absolu de l’instance. Exécuter les commandes une par une. En cas d’écart, arrêter avant de poursuivre.

```sh
f='NOM_COMPLET.sh'
ETAT=/var/lib/tempo-linux
uname -m
sha256sum "$f"
sha256sum -c "$f.sha256"
```

Comparer la première empreinte à celle reçue par un canal indépendant. Vérifier que le fichier de contrôle désigne bien ce lanceur. Attendre `x86_64` pour amd64 ou `aarch64` pour arm64. Le script contient des données binaires. Conserver ses octets et ses fins de ligne. Utiliser un fichier local intact, les utilitaires GNU et un dossier `/tmp` autorisant l’exécution. Si la politique l’interdit, demander le lanceur ELF adapté.

```sh
sh "./$f" --verify-bundle
sh "./$f" --bundle-info
```

Relever `version`, `architecture` et `sourceSha`. Pour **une installation neuve**, remplacer le nom d’exemple et vérifier le plan.

```sh
sh "./$f" --install --plan --state-dir "$ETAT" --lan-host tempo.example.test
```

L’assistant peut installer Docker, publier les ports choisis et activer les tâches système. Dans la fenêtre autorisée, lancer la commande suivante.

```sh
sudo sh "./$f" --assistant --state-dir "$ETAT"
```

Vérifier le plan proposé. Saisir `M` pour le modifier. À la dernière confirmation, `OUI` applique le plan et Entrée annule. Le parcours standard crée le premier compte dans l’application. Consulter le menu 3 pour le lien et l’emplacement privé du code. Contrôler le certificat public avec le menu 4 avant d’ouvrir `/premiere-installation`. Une fois le compte créé, vérifier la connexion et la fermeture de l’assistant. Exclure codes, mots de passe et clés des captures et des journaux.

## 3. Contrôler la santé et l’interface

```sh
sudo sh "./$f" --menu --state-dir "$ETAT"
sudo sh "./$f" --taches --state-dir "$ETAT" --etat
```

Le menu 7 permet de sélectionner l’instance. Vérifier la santé dans le menu 2 et les minuteurs dans le menu 8. Sur une installation standard sans sélection antérieure, douze minuteurs sont activés, dont dix traitements métier et deux opérations de protection des données. Contrôler la sélection enregistrée, l’activation au démarrage et le dernier résultat de chaque service.

Pour les commandes avancées, extraire le paquet de la version concernée dans un dossier **neuf**. Dans un nouveau terminal, redéfinir `f` et `ETAT`. Conserver le dossier d’extraction hors du répertoire d’état.

```sh
PAQUET="$PWD/inspection"
sh "./$f" --extract-to "$PAQUET"
T="$PAQUET/tempo"
"$T" linux release verify "$PAQUET"
sudo "$T" linux instance validate --state-dir "$ETAT"
sudo "$T" linux instance health --state-dir "$ETAT"
sudo "$T" linux instance identity-check --phase all --state-dir "$ETAT"
```

Les commandes `certificate` et `addresses` acceptent aussi `--state-dir "$ETAT"`. Pour une nouvelle adresse, contrôler la proposition avec `--ajouter` ou `--retirer` avant d’autoriser l’application. Tout relais réseau sur une machine virtuelle exige sa propre validation.

**Recette sur données fictives.** Garder les courriels sortants désactivés. Vérifier les droits d’un salarié et d’un responsable. Sur ordinateur et mobile, en clair et en sombre quand ces thèmes sont disponibles, ouvrir **Calendrier** et contrôler les points suivants.

- En planning mensuel, faire défiler puis utiliser **Aller à aujourd’hui**. La première date visible doit être entière. Vérifier les noms et les colonnes du matin et de l’après-midi.
- En calendrier hebdomadaire, ouvrir le détail d’une date. En vue annuelle, contrôler les alertes et le nombre d’absents sous la date.
- En carte de chaleur, vérifier l’alignement des jours. En mode **Confort**, sélectionner un jour numéroté puis vérifier la date ouverte. Comparer les modes **Équipe** et **Membres**.
- Après reconnexion et redémarrage planifié, retrouver le compte, son avatar et les données témoins. Consigner le résultat sans donnée personnelle.

## 4. Sauvegarder et éprouver la restauration

Prévoir une interruption. Le menu 5 ou la première commande ci-dessous suspend les services pendant la copie. Utiliser le binaire extrait de la version en service. Sans `--dest`, Tempo crée un dossier horodaté sous `$ETAT/backups`. Une destination explicite doit être un sous-dossier direct neuf de ce répertoire.

```sh
sudo "$T" linux instance backup --state-dir "$ETAT"
sudo "$T" linux instance health --state-dir "$ETAT"
```

Reprendre le chemin absolu renvoyé dans `backup`. Protéger les bases, les volumes, la configuration, les secrets et les certificats avec le manifeste et les empreintes. Garder une copie chiffrée hors de l’hôte et conserver les images et le paquet correspondants.

```sh
SAUVEGARDE="$ETAT/backups/NOM_RENVOYE"
sudo "$T" linux instance restore --state-dir "$ETAT" \
  --from "$SAUVEGARDE" --env all --disposable
```

Attendre `status` égal à `passed` et conserver le reçu de restauration. Le test utilise des bases et volumes temporaires. En mode jetable, `--env dev`, `staging` ou `prod` limite les bases contrôlées. Les volumes sont toujours testés. Pour qualifier une reprise complète, contrôler aussi le redémarrage, les fichiers et les comptes sur une instance isolée.

## 5. Mettre à jour une instance connectée

Choisir une fenêtre de maintenance. Relever les versions actives et les images, vérifier l’espace disponible et le point de reprise de la section 4. Refaire les vérifications de la section 2 avec le **nouveau** lanceur, sans lancer l’assistant. Garder le même `ETAT` et extraire le nouveau paquet dans un autre dossier.

```sh
CIBLE="$PWD/nouvelle-version"
sh "./$f" --extract-to "$CIBLE"
N="$CIBLE/tempo"
"$N" linux release verify "$CIBLE"
sudo "$N" linux instance update --state-dir "$ETAT" --package "$CIBLE" --plan
```

L’option `--package` reçoit le dossier extrait contenant `MANIFEST.json`. Le plan contrôle les images, la santé et l’historique SQL. Il peut conserver le paquet dans `$ETAT/releases` sans basculer les services. Examiner notamment `schemaChanged`. Après autorisation, reprendre la commande sans `--plan`.

```sh
sudo "$N" linux instance update --state-dir "$ETAT" --package "$CIBLE"
```

Tempo crée une sauvegarde préalable et en teste la restauration. Il suspend ensuite le proxy et les applications, applique les migrations, vérifie le schéma et redémarre la nouvelle version. Conserver le chemin de `receipt.json` renvoyé dans `receipt`, ainsi que `migration-plan.json` et `applied-schema.json` du même dossier. Refaire les contrôles de la section 3 avec la nouvelle version.

## 6. Décider du retour

**Retour applicatif.** Le reçu doit correspondre à cette instance et à la version active. Il doit indiquer `kind=update`, `phase=passed` et `schemaChanged=false`. L’ancien paquet et ses images doivent rester disponibles. Remplacer le chemin d’exemple par celui du reçu réel.

```sh
RECU="$ETAT/receipts/update-IDENTIFIANT/receipt.json"
sudo "$N" linux instance rollback --state-dir "$ETAT" --receipt "$RECU" --plan
```

Après validation du plan et autorisation, reprendre la commande sans `--plan`. Contrôler la santé, la révision, les identités, les minuteurs et la persistance.

**Échec de bascule ou schéma modifié.** Conserver l’état `a-verifier` et le reçu éventuel. Examiner la dernière phase et le point `backupPoint`. Ne pas modifier le reçu ni supprimer les verrous pour contourner un refus. Qualifier la restauration sur copie et évaluer les écritures postérieures à la sauvegarde.

**Remplacement réel.** Une restauration sans `--disposable` remplace les trois bases, les volumes, les fichiers et les secrets. Elle nécessite une autorisation distincte, les images et la version sauvegardées, puis la ressaisie de l’identifiant exact dans un terminal. L’option `--confirm-instance` est réservée aux instances de test jetables. Refaire les contrôles de la section 3 avant réouverture.
