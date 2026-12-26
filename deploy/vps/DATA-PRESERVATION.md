# Déployer sans réécrire les données administrées

`tempo vps install` sans option livre le code et les migrations versionnées. Il refuse
une PROD non initialisée. Il ne lance ni bootstrap, ni réparation ACL, ni
normalisation des super-administrateurs, ni synchronisation de calendriers.
Il ne copie pas PROD vers DEV ou STAGING. Les tests utilisent exclusivement une
base temporaire distincte, détruite après la gate.

La sauvegarde et sa restauration de contrôle dans une base isolée restent
obligatoires avant les migrations PROD. Ce contrôle ne restaure jamais la base
servie. Une migration SQL peut elle-même transformer des données : examiner son
contenu avant publication, même avec ces protections de script.

Les unités des jobs métier sont actualisées, mais leurs timers ne sont ni
activés, ni arrêtés, ni redémarrés par une mise à jour ordinaire. Les timers déjà
actifs poursuivent leur cadence. L'activation d'un nouveau worker est une
opération nommée distincte, par exemple `systemctl --user enable --now
tempo-email-outbox.timer` après vérification du besoin. Une ancienne
désactivation d'acquisition, de clôture ou de rétention est ainsi préservée.

## Premier provisionnement

`tempo vps install --initialize-prod` est réservé à une base réellement vierge.
L'option est contrôlée avant la gate, puis le bootstrap vérifie à nouveau toutes
les tables métier dans sa transaction. Une organisation existante ou un état
partiel est refusé. Il n'existe aucun mode de remise à zéro.
Le dump pré-migration est réellement restauré avec `tempo vps restore-test --expect-empty` :
ce mode exige l'absence de toute ligne métier au lieu d'exiger une organisation
déjà initialisée. Une mise à jour normale conserve les contrôles stricts de
schéma, migrations et organisation de `tempo vps restore-test` sans option.

Organisation, types, politiques, calendrier de fériés, rythme initial,
administrateur et rôles ACL sont créés dans une transaction sérialisable.
Un verrou de provisionnement est borné à une seconde d'attente. Les identifiants
initiaux sont écrits dans un **nouveau** fichier local
`shared/bootstrap-admin.credentials`, mode 600 ; ils ne sont jamais imprimés.
Un échec de la transaction retire ce fichier créé pendant la tentative. Un
fichier préexistant n'est jamais écrasé. Le mot de passe doit être changé à la
première connexion. Le calendrier scolaire reste à configurer explicitement.

Les commandes `tempo migrate-acl`, `tempo normalize-platform-admin` et
`tempo sync-school-holidays` restent des opérations métier ponctuelles. Ils ne font
pas partie du déploiement normal. Leur caractère idempotent ne signifie pas
qu'ils préservent chaque décision administrée : ils peuvent créer des
assignations, retirer des privilèges ou remplacer des périodes de calendrier.

## Preuve avant/après, entièrement sur le VPS

Exécuter ces commandes **sur le VPS**, dans le checkout source validé, avec le
compte opérateur. Aucun contenu de ligne, dump, fichier d'identifiants ou clé ne
doit être rapatrié. La capture est une transaction `REPEATABLE READ READ ONLY`,
avec attente de verrou maximale de 1 seconde, requêtes limitées à 5 secondes et
budget de lecture total d'environ 15 secondes. Elle n'arrête pas l'application
et ne réserve pas un verrou entre les deux captures.

### Relevé initial

Préparer un répertoire privé, une clé aléatoire de 32 octets et les variables de connexion de l’opérateur par le mécanisme de secrets du VPS. La clé doit être un fichier ordinaire privé, sans lien, appartenant à l’opérateur. Les chemins fournis à la commande de capture doivent être absolus. Conserver cette même clé pour le second relevé. Ne jamais afficher la clé ni les paramètres de connexion.

Après les contrôles préalables, au plus près de la migration, prendre le premier relevé. Dans les commandes suivantes, remplacer les chemins en majuscules par les chemins locaux prévus. La capture exige un environnement de production reconnu et refuse d’écraser un fichier existant.

```console
tempo fingerprint-business-data --key-file /DOSSIER/CLE --output /DOSSIER/avant.json
```

### Relevé final et comparaison

Après les migrations et les contrôles de santé, utiliser le relevé initial pour fixer le début de la fenêtre d’audit. L’option historique `--since` reste disponible avec une date UTC explicite.

```console
tempo fingerprint-business-data --key-file /DOSSIER/CLE --output /DOSSIER/apres.json --since-file /DOSSIER/avant.json
tempo compare-business-data /DOSSIER/avant.json /DOSSIER/apres.json
```

PostgreSQL agrège les empreintes des lignes avant de transmettre le résultat intermédiaire au processus local. Celui-ci utilise la clé privée pour calculer un HMAC par table. Les relevés v1 contiennent les agrégats, les instants, la référence de l’instantané et les comptes d’actions. Les valeurs métier restent dans PostgreSQL.

La comparaison fonctionne hors ligne avec les deux relevés privés. Elle ne lit aucune clé. Le tableau `changes` donne les noms des tables ajoutées, absentes ou modifiées, les catégories et les nombres de lignes. `auditActions` donne les compteurs du second relevé. Pour les interpréter, vérifier que `auditSinceMatches` vaut `true`. Une différence généralisée peut indiquer que les clés utilisées pour les deux captures diffèrent.

L'égalité prouve l'égalité des lignes et colonnes comparées à ces deux instants,
pas l'absence d'une modification intermédiaire ensuite annulée. Une table
nouvelle attendue et vide est un changement de schéma normal. Un ajout de
colonne modifie aussi l'empreinte des lignes : rapprocher le résultat des
migrations approuvées. Les tables d'exploitation `Session`, `Notification`,
`EmailOutbox`, `AuditEvent` et `JobRun` (suivi des tâches planifiées) sont
signalées séparément ; elles évoluent avec l'activité normale.

Une différence métier n'est pas automatiquement une erreur : demandes,
décisions, passations, changements de profil et jobs déjà planifiés peuvent
avoir eu lieu pendant le déploiement. Rapprocher les comptes d'actions agrégés,
les horaires des timers et les opérations connues, puis examiner localement les
événements nécessaires avec les droits de l'opérateur. L'audit ne garantit pas
qu'une écriture SQL externe a été enregistrée. Une divergence inexpliquée impose
une investigation ; **aucune restauration, suppression ou annulation automatique
n'est déclenchée**. Ne pas figer durablement l'équipe pour obtenir artificiellement
des empreintes identiques.
