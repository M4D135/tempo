# Isolation E2E multi-navigateurs — 23 octobre 2026

## Problème corrigé

Avec `E2E_CROSS_BROWSER=1`, les cinq projets Playwright (`desktop`, `mobile`,
`firefox`, `webkit`, `webkit-mobile`) partageaient une seule base et un seul
serveur. Les scénarios mutateurs du premier navigateur modifiaient l'état vu par
les suivants, d'où des échecs en cascade.

Chaque projet dispose désormais de **sa propre base PostgreSQL jetable** et de
**son propre serveur**. Le mode historique (Chrome seul) garde un serveur et une
base `*_test` fournie par l'appelant, avec la même interdiction de toute base
non suffixée `_test`.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `tests/e2e/project-database.ts` | résolution pure des cibles, gardes, sélection `--project`, propriété des bases |
| `tests/e2e/run-identity.ts` | identités pures : run (nommage) et invocation (128 bits, propriété) |
| `tests/e2e/run-id.ts` | identifiant de run unique, généré une fois et hérité par les workers, serveurs et teardown |
| `tests/e2e/run-manifest.ts` | revendications exclusives et manifestes v2 sur disque |
| `tests/e2e/disposable-database.ts` | `CREATE`/`DROP DATABASE` validés (loopback, `_test`) |
| `tests/e2e/environment.ts` | exporte les cibles résolues et `E2E_RUN_ID` |
| `playwright.config.ts` | invocation fraîche, un `webServer` par projet, `baseURL`, `gracefulShutdown` |
| `scripts/prepare-e2e-project-db.ts` | revendique puis crée la base du projet, refuse une base existante |
| `scripts/teardown-e2e-project-dbs.ts` | supprime uniquement les bases réellement créées par l'invocation |
| `scripts/start-e2e-standalone.ts` | consomme `DATABASE_URL`/`E2E_BASE_URL` du projet, sans rejouer la résolution |
| `tests/unit/e2e-project-database.test.ts` | rejets, sélection, revendications, manifestes réels sur dossier temporaire |
| `tests/integration/e2e-disposable-database.test.ts` | `CREATE`/`DROP` réels sur PostgreSQL, refus d'une cible non jetable |

## Nommage et gardes

```
<base sans _test>_<runId>_<projet>_test
ex. tempo_e2e_093015_4242_ab12cd34_firefox_test
```

- base de référence et bases cibles obligatoirement suffixées `_test`, dans
  tous les modes, y compris historique ;
- hôte PostgreSQL et `E2E_BASE_URL` loopback uniquement ;
- identifiant ≤ 63 octets (refus explicite au-delà) ;
- mêmes règles que `assertDestructiveDevelopmentDatabase`, réappliquées sur
  chaque base dérivée et dans les scripts ;
- identifiants de run : 6 à 24 caractères alphanumériques ;
- invocation : 32 caractères hexadécimaux, générés à chaque exécution de
  Playwright et **jamais repris de l'environnement**.

## Cycle de vie

1. Playwright évalue `playwright.config.ts` : `runId` fourni (`E2E_RUN_ID`) ou
   généré, invocation aléatoire neuve, `--project` filtre les serveurs démarrés.
2. Pour chaque projet : `prepare-e2e-project-db.ts` vérifie la cible canonique,
   prend une **revendication exclusive** (`... .claim`, ouverture `wx`), puis
   `CREATE DATABASE`. Une base déjà présente fait échouer le démarrage : jamais
   de réutilisation ni d'écrasement.
3. Après la création seulement, un manifeste v2
   `${TMPDIR}/tempo-e2e-runs/<invocation>.<projet>.json` est écrit atomiquement.
   Il contient l'invocation, le runId, le projet, le nom SQL **et l'identité non
   secrète du serveur** (`host`, `port`, `user`).
4. `prisma migrate deploy` puis `pnpm db:seed`, puis le serveur standalone sur
   `basePort + index` (3140 à 3144 par défaut), arrêt `SIGTERM` en 5 s. Le
   serveur de développement éventuel reste sur `127.0.0.1`.
5. `globalTeardown` ne retient que les manifestes de **cette invocation** dont la
   revendication est intacte, le projet/le nom canoniques et le serveur
   identiques. Il supprime ces bases (`DROP DATABASE ... WITH (FORCE)`), puis
   retire manifeste et revendication. Un fichier périmé — même avec un `runId`
   réutilisé —, une revendication absente, un serveur différent ou un manifeste
   incohérent n'autorise aucune suppression.

## Concurrence

Deux invocations simultanées avec la même base de référence créent des bases
disjointes grâce au `runId`. Si deux invocations réutilisaient le même `runId`,
elles viseraient le même nom de base : la seconde échoue sur « base existante »
et ne peut ni revendiquer ni supprimer celle de la première. Les ports restent `basePort +
index` : deux runs complets simultanés sur la même machine doivent utiliser des
`E2E_BASE_URL` différents (par exemple 3140 et 3150) ou des `--project`
disjoints, sinon Playwright échoue au démarrage du second serveur.

## Sélection `--project`

Le contrat de la CLI Playwright installée est respecté : plusieurs valeurs
après `--project`, option répétable, jokers `*`, noms insensibles à la casse,
pas de découpage sur virgule. Un projet sélectionné obtient toujours son
serveur ; un nom inconnu ou une option sans valeur échoue explicitement.

## Nettoyage après crash

Un crash entre `CREATE DATABASE` et le teardown laisse la base, son manifeste et
sa revendication. Rien n'est supprimé automatiquement au démarrage suivant : les
preuves d'une autre invocation ne sont jamais revendiquées. Pour un nettoyage
manuel, identifier l'invocation concernée puis :

```bash
psql "postgresql://tempo:tempo@127.0.0.1:54330/postgres" \
  -c 'DROP DATABASE IF EXISTS "<base>" WITH (FORCE)'
rm "$TMPDIR/tempo-e2e-runs/<invocation>.<projet>.json" \
   "$TMPDIR/tempo-e2e-runs/<invocation>.<projet>.claim"
```

Ne jamais supprimer en masse les fichiers du dossier : ils peuvent appartenir à
une autre exécution.

## Commandes

```bash
# mode historique (porte VPS / Chrome seul) : base loopback *_test obligatoire
E2E_DATABASE_URL=postgresql://tempo:tempo@127.0.0.1:54330/tempo_check_test \
E2E_BASE_URL=http://127.0.0.1:3119 pnpm exec playwright test --grep @release

# qualification complète
E2E_CROSS_BROWSER=1 E2E_DATABASE_URL=postgresql://tempo:tempo@127.0.0.1:54330/tempo_check_test \
E2E_BASE_URL=http://127.0.0.1:3140 E2E_STANDALONE_DIR=.next/standalone \
pnpm exec playwright test

# un seul moteur
E2E_CROSS_BROWSER=1 ... pnpm exec playwright test --project=firefox
```

## Limites

- Les ports ne sont pas alloués dynamiquement ; voir « Concurrence ».
- Les bases ne sont pas supprimées si le processus est tué brutalement ; voir
  « Nettoyage après crash ».
- Le dossier de preuves est global à l'utilisateur (`$TMPDIR`) ; il ne contient
  aucun secret, seulement invocation, runId, projet, nom de base et identité
  serveur.

## Validation indépendante du 23 octobre 2026

La revue a aussi verrouillé le suffixe `_test` du nom SQL effectivement créé ou supprimé, indépendamment de l’URL de référence, et couvert les valeurs variadiques après `--project=nom`. Les contrôles indépendants passent : 2 843 tests unitaires/intégration, 64 E2E `@release` en mode historique desktop/mobile, lint, TypeScript et build. Les tests ciblés finaux passent (26). La validation multi-navigateurs déléguée a été relue : 76 E2E sur les cinq projets, plus 28 répétitions de l’export.
