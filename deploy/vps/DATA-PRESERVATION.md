# Déployer sans réécrire les données administrées

`install.sh` sans option livre le code et les migrations versionnées. Il refuse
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

`install.sh --initialize-prod` est réservé à une base réellement vierge.
L'option est contrôlée avant la gate, puis le bootstrap vérifie à nouveau toutes
les tables métier dans sa transaction. Une organisation existante ou un état
partiel est refusé. Il n'existe aucun mode de remise à zéro.
Le dump pré-migration est réellement restauré avec `restore-test.sh --expect-empty` :
ce mode exige l'absence de toute ligne métier au lieu d'exiger une organisation
déjà initialisée. Une mise à jour normale conserve les contrôles stricts de
schéma, migrations et organisation de `restore-test.sh` sans option.

Organisation, types, politiques, calendrier de fériés, rythme initial,
administrateur et rôles ACL sont créés dans une transaction sérialisable.
Un verrou de provisionnement est borné à une seconde d'attente. Les identifiants
initiaux sont écrits dans un **nouveau** fichier local
`shared/bootstrap-admin.credentials`, mode 600 ; ils ne sont jamais imprimés.
Un échec de la transaction retire ce fichier créé pendant la tentative. Un
fichier préexistant n'est jamais écrasé. Le mot de passe doit être changé à la
première connexion. Le calendrier scolaire reste à configurer explicitement.

Les scripts `migrate-acl.ts`, `normalize-platform-admin.ts` et
`sync-school-holidays.ts` restent des opérations métier ponctuelles. Ils ne font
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

Après la gate, au plus près de la migration et de la bascule :

```bash
umask 077
tempo_shared="$HOME/apps/tempo/shared"
tempo_proof_dir=$(mktemp -d "$tempo_shared/data-proof-$(date +%Y%m%dT%H%M%S).XXXXXX")
openssl rand -out "$tempo_proof_dir/key" 32
tempo_prod_url=$(sed -n 's/^DATABASE_URL=//p' "$tempo_shared/env.prod")
TEMPO_ENV=prod DATABASE_URL="$tempo_prod_url" pnpm exec tsx scripts/fingerprint-business-data.ts \
  --key-file "$tempo_proof_dir/key" --output "$tempo_proof_dir/before.json"
```

Après les migrations et les contrôles de santé, reprendre **la même clé**, sans
rejouer sa création :

```bash
tempo_proof_since=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["startedAt"])' "$tempo_proof_dir/before.json")
TEMPO_ENV=prod DATABASE_URL="$tempo_prod_url" pnpm exec tsx scripts/fingerprint-business-data.ts \
  --key-file "$tempo_proof_dir/key" --output "$tempo_proof_dir/after.json" \
  --since "$tempo_proof_since"
```

Les fichiers JSON contiennent uniquement les noms de tables, nombres de lignes,
empreintes globales HMAC-SHA-256, instants et comptes d'actions d'audit. Toutes les
valeurs métier, y compris identités et secrets d'authentification, sont hachées
dans PostgreSQL avant leur agrégation. Seule une agrégation intermédiaire passe
au processus local pour son HMAC ; aucun hash individuel n'est exporté. La clé
aléatoire reste privée sur le VPS et empêche de deviner des valeurs à partir des
empreintes finales.

Comparer localement, sans afficher de contenu métier :

```bash
python3 - "$tempo_proof_dir/before.json" "$tempo_proof_dir/after.json" <<'PY'
import json, sys
before, after = [json.load(open(path)) for path in sys.argv[1:]]
left = {row['table']: row for row in before['tables']}
right = {row['table']: row for row in after['tables']}
for table in sorted(left.keys() | right.keys()):
    a, b = left.get(table), right.get(table)
    if a is None or b is None:
        print(table, 'TABLE AJOUTÉE' if a is None else 'TABLE ABSENTE')
    elif a['hmac'] != b['hmac']:
        print(table, a['category'], 'MODIFIÉE', a['rows'], '→', b['rows'], 'lignes')
print('Actions agrégées depuis la capture initiale :', after['auditActions'])
PY
```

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
