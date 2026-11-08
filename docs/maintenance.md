# Runbook d'exploitation — Tempo sur amiga-vps

Tout ce qu'il faut pour installer, déployer, sauvegarder et diagnostiquer.
Commandes données pour le VPS (compte `ddd`), valables ailleurs avec les
chemins adaptés.

## 1. Carte du territoire

```
~/apps/tempo/
├── repo-work/            # dépôt git de travail + node_modules (source des builds)
├── repo-jobs/            # checkout des tâches planifiées, aligné sur current après chaque déploiement validé
├── releases/<TS>/        # build standalone + scripts d'exploitation épinglés
├── current -> releases/… # release active (prod ET dev partagent l'artefact)
├── shared/
│   ├── env.prod env.dev env.staging  # variables par environnement (chmod 600)
│   ├── postgres/         # cluster PG 16 utilisateur, port 55440 + mots de passe
│   ├── uploads-prod/ uploads-dev/ uploads-staging/
│   ├── backups/          # dumps toutes les six heures pg_dump (rétention 30 j)
│   └── maintenance.lock  # verrou anti-déploiements concurrents
└── incoming/
```

Services utilisateur systemd : `tempo-postgres` (55440), `tempo` (prod,
127.0.0.1:3400), `tempo-dev` (dev isolé, 3401), `tempo-staging` (3402), `tempo-backup`,
`tempo-accrual`, `tempo-closeout`, `tempo-reminders`, `tempo-attendance-reminders`,
`tempo-email-outbox`, `tempo-offboarding-sweep`, `tempo-projection`, `tempo-retention`,
`tempo-restore-test`, `tempo-alert@`, `caddy-shared-apply`. Le vhost
`tempo.estrasse.fr` (Caddy partagé) route prod/dev/préproduction selon le cookie
`tempo_runtime` posé par les endpoints `/__tempo/environment/*`.

## 2. Déployer une nouvelle version

```bash
# Depuis le clone Mac jetable, après commit :
bash scripts/deploy-from-mac.sh
```

Ce script pousse d’abord vers GitHub, vérifie le commit canonique, transfère
au VPS un bundle Git incrémental contrôlé par SHA-256, impose un fast-forward
strict, puis lance `install.sh`. Le transfert par bundle ne nécessite aucun identifiant GitHub sur le VPS.

`install.sh` est idempotent et fait TOUT : cluster PG, bases + rôles, fichiers
env, `pnpm install`, `prisma generate` (avec vérification que le client généré
est identique au commit), porte qualité avec base d'intégration éphémère, build
PROD unique, release horodatée, migrations DEV et staging, sauvegarde restaurée
de contrôle puis migration PROD, bascule
`current`, redémarrage DEV → staging → PROD et santé HTTPS. Le rollback couvre
les trois processus et Caddy ; la rotation n'intervient qu'après validation.
Une mise à jour ordinaire conserve les données métier, les droits, les comptes
plateforme et l'état des tâches métier. Seule l'option `--initialize-prod`,
réservée à une base vierge, effectue le provisionnement initial.

Règles d'or :

- Le checkout doit être **propre** (`git status` vide) sinon l'install refuse.
- Ne jamais éditer une migration déjà appliquée en production.
- Un échec DEV n'interrompt pas la PROD encore active.
- La clé `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` est créée une fois dans `shared/`
  et injectée à chaque build : ne jamais la régénérer pendant une release.
- Le secret `MAIL_ACTION_SECRET` des liens de décision email est généré une
  fois dans `shared/mail-action-secret.key`, protégé en `0600`, puis injecté
  dans les trois environnements sans être affiché. Sa perte invalide les liens
  encore ouverts ; ne jamais le remplacer pendant une release ordinaire.
- La clé `SSO_SECRET_KEY` chiffre au repos le secret client SSO. Elle est
  générée une fois dans `shared/sso-secret.key` (`0600`) et injectée dans les
  trois environnements. Sa perte rend le secret enregistré illisible (le SSO
  se désactive) : il faut alors saisir de nouveau le secret client. Un secret
  enregistré avant ce chiffrement reste lisible et se chiffre au prochain
  enregistrement des réglages SSO.

### Migrations en pratique

Créer une migration sur une base locale jetable suffixée `_test` :

```bash
pnpm db:start   # PostgreSQL embarqué 127.0.0.1:54330 (repo-work/.devdb)
TEMPO_ENV=dev DATABASE_URL="postgresql://tempo:tempo@127.0.0.1:54330/tempo_schema_test" \
  pnpm exec prisma migrate dev --name <nom_snake_case>
git add prisma/migrations src/generated/prisma && git commit
```

Le déploiement suivant applique via `prisma migrate deploy` (dev, staging puis prod).

## 3. Sauvegardes et restauration

- `tempo-backup.timer` : `pg_dump -Fc` 00h30, 06h30, 12h30 et 18h30 des bases prod, dev et
  staging vers `shared/backups/`, rétention 30 jours. `tempo-restore-test.timer`
  restaure réellement le dernier dump PROD chaque semaine. Vérifier :
  `systemctl --user list-timers tempo-backup.timer tempo-restore-test.timer` et
  `ls -lh shared/backups`. Le test échoue si le dernier dump a plus de 48 h.
- Restaurer une base (opération destructive, service arrêté) :
  ```bash
  systemctl --user stop tempo.service
  /usr/lib/postgresql/16/bin/pg_restore --clean --if-exists \
    -d "postgresql://tempo_prod:$(cat shared/postgres/tempo_prod.pw)@127.0.0.1:55440/tempo_prod" \
    shared/backups/tempo_prod-<date>.dump
  systemctl --user start tempo.service
  ```
- Les avatars importés vivent dans `shared/uploads-prod` — les inclure dans
  une sauvegarde externe (rsync). `deploy/vps/restore-uploads.sh` aide au
  rétablissement.
- Copie hors site chiffrée : `tempo-backup-offsite.timer` (quotidien 05h30) est
  installé par le déploiement mais reste désactivé ; il exige une destination
  configurée et un transfert vérifié. Voir `docs/backup-offsite.md`.
- Rafraîchir la base DEV depuis PROD : `deploy/vps/refresh-dev-from-prod.sh`
  (sanitarise ce qui doit l'être — lire le script avant usage).

## 4. Tâches planifiées métier

| Timer | Rôle | Horaire |
|---|---|---|
| `tempo-accrual` | acquisition mensuelle des droits | mensuel |
| `tempo-projection` | projection des soldes | mensuel |
| `tempo-reminders` | rappels quotidiens | quotidien |
| `tempo-closeout` | clôture à la borne de l’exercice configuré | vérification quotidienne à 04h05 (Europe/Paris), écriture uniquement le premier jour de l’exercice dans le fuseau de l’organisation |
| `tempo-recharge` | crédite les occurrences arrivées à échéance des programmes de recharge, sans rattrapage rétroactif implicite | quotidien 01h45 (Europe/Paris), désactivé à l’installation |
| `tempo-email-outbox` | livraison email, reprises et purge de l’historique technique | toutes les cinq minutes |
| `tempo-shift-swap-expiry` | expiration des propositions d’échange invalides ou commencées | toutes les cinq minutes |
| `tempo-attendance-reminders` | rappels de pointage (sessions restées ouvertes) | toutes les cinq minutes |
| `tempo-backup` | sauvegarde des trois bases et des uploads | 00h30, 06h30, 12h30 et 18h30 |
| `tempo-backup-offsite` | copie chiffrée hors site des sauvegardes PROD, facultative : installée mais désactivée par défaut | quotidien 05h30 |
| `tempo-offboarding-sweep` | cohérence des comptes désactivés | nuit 03h45 |
| `tempo-retention` | purge RGPD selon la politique configurée | quotidien 04h30 |
| `tempo-restore-test` | restauration isolée du dernier dump PROD | dimanche 04h30 |
| `tempo-dependency-audit` | audit des dépendances sans mise à jour | lundi 07h15 |
| `tempo-logrotate` | rotation des journaux techniques | toutes les quinze minutes |

Les horaires sont exprimés en `Europe/Paris`. Les jobs métier sont exécutés
depuis la release active, reçoivent `env.prod` par leur unité (`EnvironmentFile=`)
et refusent de démarrer si le checkout Git ne correspond
pas exactement à son commit ou contient des changements locaux. Leurs relances
sur échec sont plafonnées à trois tentatives.

Supervision : chaque tâche TypeScript inscrit ses exécutions dans la table
`JobRun` (début, fin, état, compteurs, code d’erreur technique ; aucune donnée
personnelle), conservées 90 jours par `tempo-retention`. Le hub Administration
affiche aux superadministrateurs un bandeau quand une tâche a échoué, s’est
interrompue ou n’a pas tourné à l’heure prévue, avec la commande à lancer. Les
cadences et marges viennent des minuteurs et sont tenues dans
`src/server/domain/job-schedule.ts` : ajouter ou changer un minuteur impose de
mettre cette table à jour (un test le vérifie). Les cinq tâches techniques,
scripts shell (`tempo-backup`, `tempo-backup-offsite`, `tempo-restore-test`,
`tempo-dependency-audit` et `tempo-logrotate`),
n’écrivent pas dans `JobRun` : leur échec déclenche `tempo-alert@` et le test
de restauration contrôle chaque semaine la sauvegarde locale lorsqu’il est activé.

Alerte d’échec : `tempo-alert@` journalise l’unité en échec et crée une
notification interne, une par unité et par heure, sans détail technique ni
donnée personnelle. Elle va aux superadministrateurs actifs, qui voient le
bandeau sur `/admin` ; seulement s’il n’existe aucun superadministrateur actif
sur la plateforme, elle revient aux administrateurs actifs habilités à gérer
les utilisateurs (`user.manage`) de chaque organisation.

## 5. Diagnostic express

```bash
systemctl --user status tempo tempo-dev tempo-postgres --no-pager
curl -s http://127.0.0.1:3400/api/health   # {"environment":"prod",…}
curl -s http://127.0.0.1:3401/api/health   # {"environment":"dev",…}
tail -n 100 ~/apps/tempo/shared/log/tempo.log
tail -f ~/apps/tempo/shared/log/*.log
```

| Symptôme | Piste |
|---|---|
| 502 sur tempo.estrasse.fr | service `tempo` down ? Caddy : `systemctl --user status caddy-shared-apply` + vhosts.d |
| Health OK mais page blanche | release incomplète : comparer `current/source-commit` et `git log` |
| « Une maintenance Tempo est déjà en cours » | `flock` occupé : un déploiement est en cours. Ne jamais supprimer `shared/maintenance.lock` : le noyau libère le verrou à la fin du processus, et supprimer le fichier permettrait deux déploiements simultanés. Attendre la fin, ou identifier le processus qui le tient (`fuser shared/maintenance.lock`). |
| Migrations refusées | base de shadow/droits : vérifier `shared/postgres/*.pw` et que `prisma migrate deploy` passe à la main avec `DATABASE_URL` de l'env |
| Lent après déploiement | premiers rendus (compilation runtime) ; sinon `journalctl` requêtes lentes |

## 6. Incident : retour arrière express

```bash
ls -1t ~/apps/tempo/releases | head -5
ln -sfn ~/apps/tempo/releases/<TS-précédente> ~/apps/tempo/current
systemctl --user restart tempo tempo-dev tempo-staging
bash ~/apps/tempo/current/deploy/vps/sync-jobs-checkout.sh   # tâches planifiées alignées sur la release rétablie
curl -s http://127.0.0.1:3400/api/health
```

Ne pas oublier : si la release avait des migrations appliquées, le code
précédent doit rester compatible (règle : migrations additives en priorité).

## 7. Recettes ponctuelles

- **Contrôler la fraîcheur des vacances scolaires** (avant chaque rentrée et
  après l'annonce d'un nouveau calendrier) :
  ```bash
  pnpm school-holidays:check
  ```
  La commande compare le catalogue embarqué à l'Open Data officiel de
  l'Éducation nationale et échoue si une année ou une borne diffère. Les
  années nationales tout juste publiées au Journal officiel peuvent précéder
  leur arrivée dans l'Open Data : vérifier alors l'arrêté Légifrance. La Corse
  reste soumise au calendrier distinct publié par son rectorat. Cette commande
  est le seul accès réseau du catalogue ; Tempo n'appelle aucune API externe
  pour afficher les calendriers.

- **Régénérer la vitrine** (captures clair/sombre, données fictives) :
  ```bash
  pnpm db:start && DATABASE_URL=… TEMPO_DEV_SEED_FORCE=1 pnpm db:seed
  TEMPO_ENV=dev DATABASE_URL=… PORT=3105 npx next start -p 3105 &
  CAPTURE_FIRST_NAME=Léa node scripts/capture-screens.mjs http://localhost:3105
  ```
  (Le script refuse toute URL non locale et utilise Chrome système.)
- **Accorder une permission à un rôle existant en prod** (les rôles
  administrés sont souverains, migrate-acl ne les écrase pas) :
  ```sql
  -- lecture avant, écriture après vérification
  SELECT permissions FROM "AclRole" WHERE name='Employé' AND "organizationId"=…;
  UPDATE "AclRole" SET permissions = … WHERE …;
  ```
  Puis journaliser la main-courante dans l'audit interne.
- **Couper un service métier temporairement** : `systemctl --user stop
  tempo-reminders.timer` — jamais `tempo-postgres` en heures ouvrées.
- **Rendre à leur auteur les demandes transférées par l’ancien offboarding**
  (décision 5, constats L2 et R3 ; opération ponctuelle, rejouable sans effet).
  Avant le lot 4, `offboardUser` réattribuait les demandes futures du partant à
  son responsable. `scripts/repair-transferred-requests.ts` rend au partant
  celles que détient encore le destinataire du transfert : seul le titulaire
  change (statut, dates et textes restent), chaque demande reçoit un événement
  `transfer_reverted` et chaque organisation concernée un audit
  `leave_request.transfer_reverted` qui ne contient que des comptes (à la
  première écriture, puis seulement quand une demande est rendue). Les
  demandes liées à des écritures de solde, à une pré-validation en attente ou
  à un relais, et celles dont la personne d’origine est introuvable ou a vu son
  compte supprimé, ou dont le titulaire a changé, sont comptées et laissées
  telles quelles : à traiter à la main.
  1. Sauvegarde : `systemctl --user start tempo-backup.service`, puis vérifier
     le dump du jour (§3).
  2. Simulation (aucune écriture ; la cible doit être confirmée) :
     ```bash
     (
       cd "$HOME/apps/tempo/repo-jobs"
       DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.prod" TEMPO_CONFIRM_TRANSFER_REPAIR=prod pnpm exec tsx scripts/repair-transferred-requests.ts
     )
     ```
     Lire les comptes : demandes à rendre, demandes laissées et motif.
  3. Écriture : même commande suivie de `--apply`.
  4. Vérification : relancer la simulation, qui doit annoncer 0 demande à
     rendre et compter parmi les demandes « déjà rendues » celles que
     l’écriture vient de rendre ; puis, en lecture seule,
     `SELECT "createdAt", data FROM "AuditEvent" WHERE action = 'leave_request.transfer_reverted';`.
     Retour arrière : restaurer la sauvegarde de l’étape 1 (§3).

## 8. Ce qu'on ne fait jamais

- Pas de reverse tunnel ni de forwarding distant vers le Spark (règle flotte).
- Pas d'édition de migration appliquée, pas de `db push` en prod.
- Pas de suppression de release sous `current`.
- Pas de mot de passe en clair dans les tickets : les provisoires passent par
  un canal à usage unique, tout le reste vit dans `shared/postgres/*.pw`
  (chmod 600).

## Activation des tâches et ressources (décision du 4 octobre 2026)

Toutes les planifications Tempo sont désactivées par défaut. L’installation
conserve leur état et n’active même pas les sauvegardes au premier bootstrap.
L’administrateur plateforme choisit chaque activation dans
**Administration → Tâches automatiques** (`/admin/taches`), sur PROD.
Le serveur relit l’état systemd, vérifie l’identité active et journalise
l’intention puis le résultat. DEV et staging ne pilotent jamais le gestionnaire.
Une activation peut exécuter immédiatement un créneau manqué (`Persistent=true`).
Désactiver un timer ne coupe pas un service déjà en cours. Les échecs restent
visibles, mais un arrêt volontaire n’est pas un retard. Une opération interrompue
peut laisser une intention sans résultat : l’état systemd affiché fait foi.
La copie hors site reste indisponible, conformément au choix VPS seul.

Quand les sauvegardes sont activées, l’intervalle nominal est de six heures
(00h30/06h30/12h30/18h30 Paris), plus au maximum dix minutes de délai aléatoire
et la durée du dump. Au changement d’heure d’automne, l’intervalle peut atteindre
sept heures. Ce n’est pas une garantie de RPO en cas d’échec. Aucune protection
contre une perte du VPS ; aucune sauvegarde périodique quand le timer est arrêté.
Le déploiement conserve sa sauvegarde ponctuelle et sa restauration de contrôle
avant migration, indépendamment de la planification.

L’installation s’exécute dans un scope utilisateur avec MemoryHigh=6G,
MemoryMax=8G, CPUWeight=25 et nice=10. Elle échoue si ces limites ne peuvent
pas être appliquées. Node est épinglé dans `.nvmrc` et pnpm dans `package.json`.
Les rôles et bases PostgreSQL sont explicitement en UTC pour les nouvelles
connexions ; aucune conversion des dates stockées n’est effectuée.

Les sorties applicatives et des jobs sont dans `shared/log/*.log` (répertoire
0700, fichiers 0600). Le timer de rotation, activable dans l’app, contrôle
les tailles toutes les quinze minutes : seuil 10 Mio, quatorze archives,
compression et âge maximal 30 jours. Ce seuil peut être dépassé entre deux
passages ou si la rotation est désactivée. `copytruncate` peut perdre les rares
octets écrits entre copie et troncature ; le journal métier `AuditEvent` est
indépendant. Les anciens journaux systemd ne sont pas supprimés.
Caddy écrit `tempo-access.log` sous son propre compte : 10 Mio, cinq archives,
quatorze jours. Le champ request entier, les en-têtes de réponse et user_id
sont retirés ; aucun token d’URL, cookie ou adresse IP dans cet accès.
L’agent d’exploitation ddd n’obtient aucun droit supplémentaire sur ces fichiers.
L’audit hebdomadaire des dépendances est aussi opt-in ; il échoue en cas
d’avis high/critical ou de registre indisponible, sans auto-mise à jour.

### Échanges de planning et données synthétiques

Le balayage `tempo-shift-swap-expiry` reste désactivé à l’installation, comme les autres tâches. Son activation se fait dans Administration → Tâches automatiques. Chaque passage traite au plus 200 propositions invalides par organisation. L’expiration au premier début de service et l’invalidation après modification sont distinguées dans le planning et dans l’audit. Aucun service n’est réaffecté par ce traitement. Même sans balayage, les décisions revalident la proposition et enregistrent son invalidation avant de refuser la décision. Le destinataire peut retirer son accord tant que l’échange n’est pas appliqué.

Le script local `pnpm exec tsx scripts/dev-allocate.ts [--year AAAA]` crédite 25 jours CP synthétiques sur les comptes DEV. Sans option, il utilise l’exercice courant dans le fuseau de chaque organisation ; `--year` désigne son année de début. Il refuse PROD et staging, ne rouvre pas les exercices clos ou gelés et ne crédite pas une seconde fois la même allocation.

### Moyenne de durée du travail sur douze semaines

Le planning et les remplacements/échanges examinent toutes les fenêtres de douze
semaines civiles (lundi à dimanche) touchées par un service proposé. Le repère
initial est 44 heures par semaine, en avertissement avec justification à la
publication ou au remplacement. L’organisation d’équipe permet de régler le
seuil, de bloquer le dépassement ou de désactiver ce repère (0).

Le calcul porte sur les services connus, pas sur un historique certifié de temps
travaillé. Il utilise les instants réels, répartit les nuits entre les semaines,
déduit les pauses et ne compte pas deux fois les chevauchements. Une pause sans
horaire est supposée prise au milieu du service et signalée comme telle. Les
lectures de voisins sont bornées à 84 jours de chaque côté et aux personnes de
l’organisation. Les anciens réglages restent lisibles sans réécriture.

### Rattrapage explicite des acquisitions

Dans **Administration → Période CP et acquisitions → Rattraper des acquisitions**,
un gestionnaire disposant de `accrual.manage` choisit une plage passée ou courante,
éventuellement une personne et un type, puis calcule l’aperçu. Limites : douze
mois et 500 lignes. L’aperçu ne crée aucun compte et ne modifie aucun solde.
Il expose les périodes comptables, taux datés, lignes déjà acquises et exclusions.
Le crédit nécessite une confirmation explicite de cet aperçu et de son environnement.

La décision utilise l’état actuel des personnes/types et la politique applicable
au premier jour de chaque mois. `User.createdAt` n’est pas une date d’embauche :
aucun droit historique, temps partiel ou prorata n’en est déduit. L’administrateur
vérifie l’éligibilité historique avant confirmation. Un changement de politique,
de période ou de protection après l’aperçu impose de recalculer. Un compte gelé,
verrouillé ou appartenant à une clôture terminée reste exclu, même s’il n’existe
pas encore. Aucune réouverture n’est effectuée.

Le CLI utilise le même service et les mêmes permissions, avec la connexion de
l’environnement chargée explicitement par l’opérateur :

```sh
pnpm exec tsx scripts/accrual-catchup.ts --organization ORG_ID --actor ADMIN_ID --from 2026-09 --to 2026-10 --user USER_ID --leave-type TYPE_ID --dry-run
pnpm exec tsx scripts/accrual-catchup.ts --organization ORG_ID --actor ADMIN_ID --from 2026-09 --to 2026-10 --user USER_ID --leave-type TYPE_ID --apply --confirm-hash EMPREINTE_DE_L_APERCU --confirm-env prod
```

Sans `--apply`, le CLI reste en lecture seule. Les mois déjà crédités, y compris
les écritures anciennes sans `sourceKey`, ne sont pas doublés. Après une réponse
perdue ou un échec partiel, recalculer l’aperçu permet de reprendre les lignes
restantes. Le CLI sort avec le code 1 si des comptes ont échoué ; l’audit et les
résultats distinguent crédits, doublons reconnus, exclusions et échecs.

Le job `tempo-accrual` reste limité au mois courant dans le fuseau de chaque
organisation. Son timer reste désactivé par défaut et se pilote dans l’app.
Un déploiement ou un rattrapage ponctuel n’active pas ce timer.

### Essais des connexions et liens de décision

`tests/integration/oidc-protocol.test.ts` utilise un fournisseur HTTP éphémère
sur loopback : découverte, PKCE S256, codes consommables une fois, vrais JWT
RS256, rotation JWKS et sessions PostgreSQL. Seules les frontières Next
cookies/en-têtes et l’adresse réseau du fournisseur synthétique sont adaptées.
Les contrôles de signature, état, nonce, audience, émetteur et compte local
s’exécutent réellement. Le sujet du jeton est une chaîne ASCII non vide de
255 caractères au plus, conformément à OpenID Connect Core §2.

`tests/integration/one-click-http.test.ts` envoie de vraies requêtes HTTP
à un serveur loopback utilisant les routes de décision. Les jetons, ACL,
demandes, étapes, audit et grand livre sont réels dans une base `_test`.
Les scénarios couvrent GET sans mutation, POST simultanés/rejoués, étapes
successives, droits retirés, comptes supprimés, isolation et expiration.
Aucun fournisseur SMTP ni envoi de message n’est nécessaire.

Ces essais ne valident pas une configuration SSO d’entreprise. Avant son
activation, vérifier le parcours avec le fournisseur choisi par l’organisation.
Source : https://openid.net/specs/openid-connect-core-1_0.html#IDToken


### Période de congés configurable

`/admin/periode-conges` règle le mois et le jour de début, communs à tous les types
(CP, RTT et autres). Le défaut reste le 1er janvier. Le 29 février est refusé :
la borne doit exister chaque année. Le droit `leaveperiod.manage` et une
confirmation explicite sont requis. Dès qu’un compte ou une clôture existe,
le changement est refusé côté serveur ; modifier une organisation historique
nécessiterait une migration des droits distincte, qui n’est pas exécutée par cet écran.
Le réglage d’alerte sans congé reste modifiable.

L’année d’un solde est son **année de début** : pour un début au 1er avril,
janvier 2027 appartient à l’exercice 2026 (01/04/2026–31/03/2027). Réservations,
consommations, annulations, raccourcissements, acquisitions, régularisations,
report et clôture utilisent ces mêmes bornes. Les exports de soldes indiquent
les dates de début et de fin. Les filtres du calendrier et l’historique annuel
des absences continuent à décrire des années civiles.

Sans année en argument, `scripts/close-year.ts` ne sélectionne que les organisations dont
l’exercice commence aujourd’hui, dans leur fuseau. Le timer demeure **désactivé**
tant que l’administrateur ne l’active pas dans `/admin/taches`. Le balayage est
quotidien afin de couvrir toutes les bornes configurables ; les autres jours
n’entraînent aucune clôture. Une panne à la borne ne déclenche pas de clôture
historique implicite : l’opérateur doit consulter l’aperçu, puis demander
explicitement l’exercice concerné avec `AAAA --org IDENTIFIANT` (l’année de début
est un argument positionnel ; `--year` est refusé) après
vérification explicite de `TEMPO_ENV` et `DATABASE_URL`. Le verrouillage et l’idempotence
restent communs au lancement manuel et au job.
Pendant qu’une clôture est en cours, aucun compte de cet exercice ne peut être créé
(`period_closing`) : la clôture a déjà chargé ses comptes et un compte ajouté resterait
ouvert après elle. L’opération refusée se relance une fois la clôture terminée.

Ce réglage ne détermine pas le régime juridique, la période légale de prise,
les reports maladie ou le fractionnement. Les soldes sont affichés comme
indicatifs et dépendent des règles validées par l’organisation.

### Règles de congés applicables

`/admin/regles-conges` (droit `leaverules.manage`) enregistre, pour le report maladie,
le fractionnement et l’ordre des départs, le régime **choisi par l’organisation** :
« Non défini » (valeur initiale), « Dispositions légales supplétives » ou « Accord ou
convention applicable » (référence obligatoire, 300 caractères au plus), ainsi que
l’unité de décompte (non définie, jours ouvrables ou jours ouvrés). Tempo ne choisit
aucune de ces valeurs et ne convertit jamais une unité en une autre.

Les réglages vivent dans la clé `leaveRules` de `Organization.settings`, sous le verrou
d’organisation : les autres réglages (période, SSO…) sont préservés. Le serveur pose
lui-même la personne et la date de validation de chaque sujet réellement modifié ; un
sujet inchangé garde sa validation d’origine, et un enregistrement sans changement
n’écrit rien. Tout changement exige une confirmation et produit un événement d’audit
`leaverules.update` limité à cette clé. La migration
`20261005090000_system_admin_leave_rules_permission` accorde le droit aux profils
système d’administration existants.

Tant qu’un sujet reste « Non défini », les fonctions qui en dépendent refusent tout
calcul ou crédit pour ce sujet. Ce réglage n’est ni un avis juridique ni une preuve de
conformité.

### Ordre des départs

`/admin/ordre-departs` (droit `departureorder.manage`) consigne une **décision humaine** :
pour une équipe et une période de prise (366 jours au plus), les critères retenus par
l’organisation (sans détail de santé ni de situation familiale), la référence éventuelle
d’un avis ou d’une consultation, puis l’ordre choisi entre des demandes **déjà validées**
de l’équipe qui chevauchent la période. Tempo ne classe personne, ne calcule aucun
critère, n’envoie aucune information, ne programme aucun rappel et ne modifie ni
demande ni solde.

- La création est refusée tant que le régime « Ordre des départs » est « Non défini »
  dans `/admin/regles-conges` ; la publication relit ce réglage sous le verrou
  d’organisation et en conserve une copie (`rulesSnapshot`).
- Chaque demande est revérifiée côté serveur (organisation, statut validé, équipe sur la
  période, chevauchement) à l’enregistrement de l’ordre puis à la publication.
- Chaque mutation vérifie la version affichée, exige un acteur actif de l’organisation
  et un droit relu en base, et produit un événement d’audit `departure_order.*` sans le
  texte des critères. La création est idempotente par identifiant de soumission.
- Une décision publiée n’est plus modifiable ; pour corriger, on l’archive (confirmation
  requise) et on en crée une nouvelle. Après publication, la date d’information
  individuelle se consigne une fois par ligne : c’est une **déclaration de l’employeur**,
  jamais une preuve de réception.
- La purge de rétention d’une demande retire sa ligne par cascade ; la décision reste.
  L’export personnel inclut la place de la personne dans chaque décision et la date
  d’information déclarée.
- La migration `20261005100000_departure_orders` est additive et accorde le droit aux
  profils système d’administration existants.

### Dossiers de droits : report maladie et fractionnement

`/admin/droits` ouvre un dossier pour une personne et un type de congé suivi en solde
(droit `leaveentitlement.manage`) ; une autre décision humaine crédite ou non (droit
`leaveentitlement.decide`). Une personne ne décide jamais d’un dossier qui la concerne.
Tempo ne calcule aucun de ces droits, ne choisit aucun régime, ne convertit aucune
unité, ne déduit rien des absences saisies et ne stocke aucune donnée de santé : la
quantité et sa justification relèvent de l’organisation. Les dates de retour,
d’information et limite sont déclaratives ; elles n’entraînent aucune expiration.

- Ouverture et décision sont refusées tant que le sujet est « Non défini » dans
  `/admin/regles-conges` ; un fractionnement exige aussi une unité de décompte choisie.
  La décision copie le réglage appliqué (`rulesSnapshot`).
- **Report maladie** : crédit possible seulement si l’exercice d’origine est clos. Tant
  qu’il ne l’est pas, ses jours sont encore sur son compte : seule la décision « sans
  crédit » est possible. Si l’origine est close, la personne qui décide déclare si la
  clôture a déjà reporté ces jours : « oui » ou « je ne sais pas » empêchent le crédit.
  Le cumul des reports crédités pour une même origine ne dépasse jamais la quantité que
  la clôture y a fait expirer.
- **Fractionnement** : au plus un dossier crédité par personne, type et exercice
  d’origine (index unique partiel) ; la borne de saisie de 30 n’est pas une règle
  juridique.
- Dès qu’un dossier existe, la période de congés n’est plus modifiable : chaque dossier
  porte un exercice d’origine. Les identifiants de soumission sont normalisés en
  minuscules.
- Le crédit est une écriture `ADJUSTMENT` unique (`leave-entitlement:<dossier>:credit`)
  sur le compte de l’exercice courant de l’organisation, datée du jour dans son fuseau.
  Il est refusé si ce compte est gelé ou clôturé, si sa clôture est en cours ou si la
  personne n’est plus active. Le compte d’origine, clos, n’est jamais modifié.
- Décisions et annulations vérifient la version affichée sous le verrou d’organisation ;
  deux décisions simultanées n’écrivent qu’une fois. L’aperçu n’écrit rien.
- L’export personnel contient les dossiers de la personne, sans le nom de qui les a
  ouverts. La migration `20261005110000_leave_entitlement_cases` est additive et accorde
  les deux droits aux profils système d’administration existants.

### Mesure de volumétrie synthétique

`scripts/benchmark-volume.ts` mesure deux lectures réelles, `getTeamPlanningWorkspace`
et `getBalances`, sur une organisation **synthétique** qu’il crée puis retire lui-même.
Il n’utilise aucune personne réelle et refuse toute cible autre qu’une base locale
jetable suffixée `_test` avec `TEMPO_ENV=dev` : jamais `tempo`, `tempo_dev`,
`tempo_staging` ou `tempo_prod`, jamais le service public.

```bash
TEMPO_ENV=dev DATABASE_URL=postgresql://…@127.0.0.1:PORT/NOM_test \
  npx tsx scripts/benchmark-volume.ts --scenario small|large [--repetitions 7] [--concurrency 1|3] [--keep]
```

- `small` : 25 personnes, 5 équipes, 1 000 demandes ; `large` : 250 personnes,
  25 équipes, 10 000 demandes. Chaque équipe reçoit un planning publié de 42 jours
  (une affectation par personne et par jour) et chaque personne un compte de solde.
- Un tour de chauffe non mesuré, puis au moins sept répétitions. Le rapport JSON
  donne par opération le nombre d’appels, la médiane, le p95, le maximum et la
  taille des résultats ; il ne contient ni nom, ni adresse, ni motif.
- Une lecture vide ou incomplète fait échouer la mesure au lieu d’être chronométrée.
- En cas d’échec, ou avec `--keep`, les données synthétiques sont conservées pour
  inspection ; la commande de retrait (`--purge synthetic-volume-…`) est affichée.

Mesure de référence du 5 octobre 2026, commit `db38c4f`, PostgreSQL 16.14 et
Node 22.22.2 sur le VPS, processus bridé (`CPUWeight=25`, 8 Go au plus), base
privée créée puis supprimée :

| Scénario | Concurrence | Planning d’équipe : médiane / p95 / max | Soldes : médiane / p95 / max |
|---|---|---|---|
| small | 1 | 50 / 70 / 92 ms | 3,4 / 5,3 / 8,2 ms |
| small | 3 | 116 / 165 / 183 ms | 7,1 / 35,5 / 64,9 ms |
| large | 1 | 86 / 115 / 129 ms | 3,2 / 5,8 / 11,9 ms |
| large | 3 | 191 / 266 / 308 ms | 4,9 / 8,7 / 61,8 ms |

Ces chiffres décrivent ce matériel, ces scénarios et des lectures en processus,
sans réseau ni rendu de page. Ils ne constituent ni une garantie de capacité ni
une mesure de la volumétrie réelle, et ne servent pas de seuil dans `pnpm test` :
relancer la mesure avant et après une modification pour comparer.

## Identité commune PROD/DEV

Une seule identité (adresse et mot de passe) sert aux deux environnements, tandis
que les données métier, les droits et les soldes restent strictement locaux.
L'environnement principal (PROD) est l'**autorité** : il détient le magasin
`IdentitySubject` et est le seul à pouvoir l'écrire. DEV n'est qu'un **client** :
son jeton ne permet que d'authentifier une personne et de lire l'état de son
identité. Aucun port supplémentaire n'est ouvert — DEV joint l'autorité dans le
processus PROD existant, en boucle locale.

### Les trois modes

| `TEMPO_IDENTITY_AUTHORITY` | `TEMPO_IDENTITY_AUTHORITY_HOST` | Rôle du processus |
|---|---|---|
| `local` (défaut) | — | Comptes indépendants, empreintes dans `User.passwordHash` (comportement historique). |
| `shared` | `1` | **Hôte** : détient le magasin, sert `/api/internal/identity/*`, applique les mutations. |
| `shared` | absent | **Client** (DEV) : authentifie auprès de l'hôte, ne mute jamais le magasin. |

### Variables

Côté serveur uniquement — aucune de ces valeurs n'est lisible depuis le
navigateur, et l'écran **Administration → Identité** n'affiche que des booléens.

| Variable | Où | Rôle |
|---|---|---|
| `TEMPO_IDENTITY_AUTHORITY` | les trois environnements | `local` ou `shared`. |
| `TEMPO_IDENTITY_AUTHORITY_HOST` | PROD seulement | `1` déclare l'hôte du magasin. |
| `TEMPO_IDENTITY_AUTHORITY_URL` | DEV seulement | URL **en boucle locale** de l'autorité (`http://127.0.0.1:3400`). |
| `TEMPO_IDENTITY_AUTHORITY_TOKEN` | DEV (lecture) et PROD | Jeton de lecture : `authenticate` + `get-status` **uniquement**. Aucune écriture, pas même un changement de mot de passe par preuve. |
| `TEMPO_IDENTITY_HOST_TOKEN` | PROD seulement | Jeton d'écriture : création, réinitialisation, changement par preuve, statut, suppression, adresse. |
| `TEMPO_DEV_ADMIN_LOGIN` | DEV seulement | Identifiant littéral du compte admin local (défaut `admin`). |
| `TEMPO_DEV_ADMIN_PASSWORD` | DEV seulement | Secret du compte admin local, **hors dépôt** et **distinct** du mot de passe DEV commun. Sans lui, aucun compte n'est créé. |
| `TEMPO_DEV_ADMIN_ORG` | DEV seulement | Organisation (slug ou identifiant) dans laquelle le compte admin local est créé. Sans elle, aucun compte n'est créé. |
| `TEMPO_DEV_SELF_PROVISION_ORG` | DEV seulement | Organisation (slug ou identifiant) qui accueille une ligne DEV **vierge** pour une personne authentifiée auprès de l'autorité mais sans compte ici. Vide = ouverture automatique désactivée. |
| `TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS` | option | Délai d'appel de l'autorité (défaut 4000). |
| `TEMPO_IDENTITY_REVOCATION_TTL_MS` / `_GRACE_MS` | option | Fraîcheur du cache de révocation, puis grâce avant échec fermé. |
| `TEMPO_IDENTITY_AUTH_RATE_LIMIT` / `_WINDOW_MS` | option | Débit d'authentification, alimenté **par les échecs seulement**. La borne qui protège un compte ne dépend pas de `x-forwarded-for`. |
| `TEMPO_IDENTITY_MAX_BODY_BYTES` | option | Corps maximal accepté par les routes internes (défaut 8192), plafonné à la lecture du flux. |

### Activer la transition

1. **Sauvegarder** d'abord (§3), puis effectuer la restauration de contrôle
   exigée par la porte de déploiement sur une base jetable. Conserver les reçus.
2. **Appliquer les migrations versionnées** par le parcours de déploiement
   contrôlé sur les trois bases. Elles sont additives (`User.identitySubjectId`,
   `User.identitySource`, `Session.subjectVersion`, table `IdentitySubject`) :
   aucun compte n'est modifié, le mode `local` reste celui de tous les processus
   tant que rien n'est déclaré.
3. **Vérifier le vhost** : le bloc `@internal` doit précéder la distribution par
   environnement. `install.sh` échoue si `/api/internal/*` n'est pas bloqué.
4. **Configurer PROD (hôte)** dans `shared/env.prod`, puis redémarrer :
   `TEMPO_IDENTITY_AUTHORITY=shared`, `TEMPO_IDENTITY_AUTHORITY_HOST=1`,
   `TEMPO_IDENTITY_AUTHORITY_TOKEN=<aléatoire 32 octets>`,
   `TEMPO_IDENTITY_HOST_TOKEN=<autre aléatoire, différent du précédent>`.
   Les deux jetons doivent être **distincts** : identiques, les mutations sont
   refusées (503). Préparer ensuite les sujets de l'hôte :
   `pnpm exec tsx scripts/migrate-identity-host.ts --dry-run` annonce les comptes
   préparables et les conflits ; le même appel sans `--dry-run` les prépare.
   Un conflit fait échouer la simulation et doit être résolu sur l'hôte.
5. **Provisionner le compte admin DEV avant la bascule des connexions** : poser
   `TEMPO_DEV_ADMIN_LOGIN=admin`, `TEMPO_DEV_ADMIN_ORG=<slug ou id d'organisation>`
   et `TEMPO_DEV_ADMIN_PASSWORD=<secret long>` dans l'environnement DEV, hors dépôt.
   Le secret doit être distinct de l'ancien mot de passe DEV commun. Depuis
   **Administration → Identité**, provisionner le compte local dédié et vérifier
   son accès. Conserver la protection HTTP de DEV pendant la préparation.
6. **Configurer DEV (client)** dans `shared/env.dev` :
   `TEMPO_IDENTITY_AUTHORITY=shared`,
   `TEMPO_IDENTITY_AUTHORITY_URL=http://127.0.0.1:3400`,
   `TEMPO_IDENTITY_AUTHORITY_TOKEN=<même jeton que la lecture PROD>`.
   Ne jamais mettre `TEMPO_IDENTITY_HOST_TOKEN` ni
   `TEMPO_IDENTITY_AUTHORITY_HOST` dans DEV.
7. **Rattacher les comptes DEV existants en place** selon la
   [procédure opérateur](identity-dev-migration.md) : export explicite sur l'hôte,
   aperçu puis application sur DEV, avec les empreintes des reçus vérifiés.
   Cette étape conserve les `User.id`, relations, droits et données métier ;
   elle ne demande aucun mot de passe de collaborateur.
8. **Retirer les anciennes connexions locales** avec l'étape `prepare` de cette
   même procédure et conserver son reçu privé. Aucun remplacement de base,
   anonymisation ni remise à zéro n'est nécessaire pour ce parcours.
9. **Contrôler** : dans chaque environnement, `/admin/identite` indique le mode,
   le rôle, le nombre de comptes rattachés et le résultat de la sonde. Tester le
   premier accès réel d'un compte rattaché, la révocation depuis PROD et le compte
   admin DEV, puis exécuter la garde avant de retirer le Basic Auth de DEV.

### Migration des comptes existants

Sur l'hôte, `scripts/migrate-identity-host.ts` prépare les sujets à partir des
empreintes bcrypt déjà présentes, sans demander les secrets des utilisateurs.
La première connexion réussie peut aussi préparer un sujet dans une transaction
avec verrou de la ligne. Un conflit est signalé et jamais écrasé.

Pour **une base DEV existante**, utiliser
[`scripts/migrate-identity-dev.ts`](identity-dev-migration.md). L'opérateur
exporte depuis l'hôte une sélection explicite et son reçu `hostSha256`, puis
examine l'aperçu DEV et applique son `previewSha256`. La correspondance s'appuie
sur les identifiants et dates de création conservés de la copie d'origine,
jamais sur une adresse ou un nom. Elle garde le même compte DEV et ses données,
y compris si son adresse locale a été anonymisée. Tout conflit, provenance
incompatible ou compte privilégié est refusé ; aucun nouveau compte n'est créé
pour contourner ce refus. L'application retire l'empreinte locale des comptes
rattachés, révoque leurs anciennes sessions et journalise les liaisons.

Le rattachement volontaire depuis **Mon profil** reste un parcours distinct
pour une personne disposant déjà d'une session valide : preuve de son identité
principale, adresse compatible et absence de droits privilégiés sont exigées.
Il ne constitue pas la procédure de premier accès aux comptes DEV existants.

Une personne **sans ligne DEV** peut recevoir une ligne DEV vierge si
`TEMPO_DEV_SELF_PROVISION_ORG` est configurée, après authentification et contrôle
de son organisation auprès de l'hôte. Aucun droit, solde ou équipe n'est hérité.
Traiter les comptes existants avant d'activer cette ouverture. Une adresse déjà
prise refuse la création ; elle ne donne jamais les droits de son propriétaire.
Sans configuration, l'ouverture reste désactivée.

### Préparation des connexions DEV et reçu

Après le rattachement, l'opérateur exécute avec l'environnement DEV chargé :

```bash
pnpm exec tsx scripts/migrate-identity-dev.ts prepare \
  --actor DEV_ADMIN_ID --organization ORGANIZATION_ID \
  --input /chemin/prive/liaisons.json --host-sha256 SHA_DU_RECU_HOTE \
  --output ~/.config/tempo/dev-identity-prepared.stamp
```

`prepare` retire uniquement les empreintes locales et les sessions des comptes
ordinaires de l'organisation `TEMPO_DEV_ADMIN_ORG` configurée, sans autoriser
d'intervention dans un autre tenant. Il conserve les données métier et
l'administrateur local dédié ; les comptes non rattachés restent fermés. Un magasin
`IdentitySubject` non vide provoque un refus et doit être examiné. Aucune
suppression de ce magasin n'est effectuée par la préparation. Le reçu est écrit
**après le commit**, en création exclusive, mode `0600`, avec des lignes LF
uniques au format suivant :

```text
preparation=identity-preserving-data-v1
completed=1
database=<nom exact de la base DEV>
host=<hostname exact de DATABASE_URL>
port=<port de DATABASE_URL, 5432 par défaut>
organization=<Organization.id de l'administrateur DEV configuré>
digest=<SHA-256 de 64 caractères hexadécimaux du manifeste hôte>
at=<date ISO>
```

Ce reçu atteste une préparation des moyens de connexion, **pas une
anonymisation**. La garde confronte base, hôte, port et organisation à la
configuration et aux données réelles. Elle contrôle toute la base, donc une
organisation encore non préparée peut empêcher la bascule. Si l'écriture du
reçu échoue après le commit, relancer la préparation vers un nouveau fichier
privé : elle est rejouable. Ne pas fabriquer ni antidater une attestation.

### DEV indépendant : retirer seulement les anciennes connexions

Si DEV et PROD ont été créés séparément, leurs identifiants de comptes et
organisations ne constituent aucune correspondance. Ne pas fabriquer un export
hôte ni rattacher des personnes sur la seule égalité de courriel. La commande
opérateur distincte suivante retire uniquement les anciens moyens de connexion
ordinaires, sans effacer de compte, équipe, droit, solde, historique ou fichier :

```bash
pnpm exec tsx scripts/migrate-identity-dev.ts prepare-independent \
  --actor DEV_ADMIN_ID --organization ORGANIZATION_ID \
  --confirmation 'RETIRER CONNEXIONS DEV dev:tempo_dev:ORGANIZATION_ID' \
  --output ~/.config/tempo/dev-identity-prepared.stamp
```

L'environnement DEV privé doit être chargé. Remplacer les deux occurrences de
`ORGANIZATION_ID` par le même identifiant exact. La commande refuse tout argument
`--input` ou `--host-sha256` : aucune correspondance n'est requise ni créée. Elle
exige le mode client partagé DEV, son jeton de lecture seul, une sonde réelle de
l'autorité, la cible SQL loopback exacte, un magasin `IdentitySubject` vide et
l'administrateur local dédié actif de `TEMPO_DEV_ADMIN_ORG`. Son empreinte doit
correspondre au secret `TEMPO_DEV_ADMIN_PASSWORD` configuré. Le secret reste dans
l'environnement privé et n'apparaît jamais dans les arguments ou le reçu.

Sous transaction et verrou, la commande relit l'administrateur puis retire
uniquement `passwordHash`, l'obligation de changer cet ancien mot de passe et les
sessions ordinaires de l'organisation. L'administrateur dédié et les autres
tenants restent intacts. Un autre compte `dev-local` dans le tenant provoque un
refus. L'audit `identity.dev_independent_credentials_prepared` décrit les IDs
concernés et les compteurs, sans empreinte de mot de passe.

Le reçu conserve les huit champs et les permissions `0600` du format précédent,
mais déclare **`preparation=identity-independent-credentials-v1`**. Son `digest`
est le SHA-256 de l'opération locale décrite dans l'audit (`preparationDigest`),
**pas un manifeste hôte**. Il est écrit après commit, en création exclusive. Le parent doit exister, être
privé (aucun droit groupe/autres), appartenir à l’opérateur et être accessible en
écriture ; ces contrôles précèdent les effets SQL. Un échec d’écriture après
commit est signalé explicitement comme une préparation déjà appliquée : relancer
la commande vers un nouveau fichier privé produit un nouveau reçu audité, sans
réintroduire les anciennes connexions.
Toutes les gardes SQL globales, de tenant, d'autorité et de configuration restent
obligatoires avant retrait du Basic Auth. Un reçu existant n'est pas écrasé ;
utiliser un nouveau fichier privé pour une nouvelle opération.

L'ouverture de nouveaux comptes partagés demande ensuite un choix opérateur
explicite de l'organisation DEV : `TEMPO_DEV_SELF_PROVISION_ORG` doit résoudre une
organisation dont le slug correspond exactement à l'origine déclarée par PROD.
Une modification ciblée du slug DEV peut conserver son ID et toutes ses relations ;
elle ne lie aucun compte. Vérifier séparément ce choix et les collisions avant
activation. Une adresse déjà présente dans DEV bloque l'ouverture automatique :
aucun droit n'est transféré et aucun compte n'est fusionné. Ces collisions exigent
une décision d'identité distincte ; ne pas les contourner en supprimant des données.

### Diagnostic

- `journalctl --user -u tempo.service -u tempo-dev.service | grep -E 'auth\.(login|authority_unavailable|revocation_unavailable)|identity\.'`
- `auth.authority_unavailable` = autorité injoignable ou jetons mal configurés :
  l'utilisateur voit « Service de connexion indisponible », **jamais** « mauvais
  mot de passe », et son compteur de tentatives n'est pas incrémenté.
- `identity.migration_refused` = un sujet existe déjà avec une autre empreinte :
  vérifier l'adresse dans l'environnement principal.
- Aucun secret, aucune URL technique n'apparaît dans les journaux ni dans l'UI.

### Retour au mode local sûr

Si la transition doit être suspendue, rétablir d'abord le Basic Auth de DEV et
conserver l'accès de l'administrateur local dédié. Dans `shared/env.dev`, remettre
`TEMPO_IDENTITY_AUTHORITY=local`, retirer l'URL et le jeton de l'autorité, puis
redémarrer DEV par le parcours d'exploitation habituel.

Les comptes ordinaires préparés n'ont **plus d'empreinte locale** : repasser en
mode local ne réactive donc pas leurs anciens mots de passe. Un accès local
ultérieur nécessite une réinitialisation individuelle autorisée. Les données
métier restent en place ; ne pas recopier les empreintes PROD vers DEV et ne pas
restaurer un ancien secret commun. PROD peut rester hôte pendant cette suspension.
Un retour local de PROD nécessite le contrôle préalable des empreintes et
statuts courants de ses comptes. Conserver les tables et colonnes d'identité :
aucune migration destructive ni suppression manuelle n'est requise.

### Retirer le Basic Auth de DEV

Le retirer avant la fin de la transition exposerait les anciennes connexions
locales de DEV. `install.sh` délègue la
décision à `deploy/vps/check-identity-transition.sh`, exécutable et testable hors
du VPS :

```bash
bash deploy/vps/check-identity-transition.sh \
  --env-prod shared/env.prod --env-dev shared/env.dev \
  --stamp ~/.config/tempo/dev-identity-prepared.stamp
```

Ce garde refuse (sortie 1 + diagnostic sans secret) sauf si **tous** ces points
sont vrais :

- `TEMPO_IDENTITY_AUTHORITY=shared` dans `env.prod` **et** `env.dev`, et
  `TEMPO_IDENTITY_AUTHORITY_HOST=1` dans `env.prod` ;
- jeton de lecture présent des deux côtés, **identique**, et **distinct** du jeton
  d'écriture ; **aucun** jeton d'écriture côté DEV ;
- `TEMPO_IDENTITY_AUTHORITY_URL` exactement `http://127.0.0.1:3400` (le port
  applicatif existant — aucun nouveau port) ;
- **preuve d'authentification technique réussie** : un `get-status` sur un
  identifiant de sonde doit répondre `404` **avec le corps attendu**
  `{"error":"unknown_subject"}`. Un `400`, `401`, `403`, `429` ou une absence de
  réponse refuse le retrait — un `403` signifie précisément que le runtime rejette
  le jeton configuré. Le jeton est transmis par un fichier de configuration privé,
  jamais dans les arguments visibles de `curl` ;
- **état courant** de DEV vérifié en lecture seule : magasin `IdentitySubject`
  vide, aucune empreinte locale sur un compte ordinaire, compte admin local
  dédié unique, actif et conforme à la configuration ;
- reçu de préparation valide portant sur **cette** base, cet hôte, ce port et
  l'organisation de l'administrateur dédié.

`install.sh` préfère `~/.config/tempo/dev-identity-prepared.stamp`. Seulement si
ce chemin est absent, il utilise l'ancienne attestation
`~/.config/tempo/dev-anonymized.stamp` (`database`, `at`, `anonymized=1`). Un
nouveau reçu présent mais invalide fait échouer la garde, sans repli sur
l'ancien fichier. Le format historique reste réservé au parcours réellement
anonymisé ; aucun des deux formats ne dispense des contrôles SQL courants.

Un simple horodatage ne suffit donc pas : c'est l'état réel du magasin qui décide.
En plus de ces contrôles automatiques, vérifier manuellement : une connexion
réelle réussit en PROD et en DEV avec les mêmes identifiants ; un mot de passe
changé dans PROD coupe la session DEV ; aucune mutation d'identité n'est possible
depuis DEV ; le compte `admin` local de DEV se connecte avec son propre secret.
**STAGING conserve son Basic Auth dans tous les cas.**

### Ce que l'installation ne fait pas

Elle ne pose aucun secret, ne crée aucun compte admin local sans secret hors
source, et n'active pas le mode partagé : l'activation réelle et la fourniture
des jetons relèvent de l'exploitant, après relecture des diffs.

## Remise à zéro exceptionnelle d'un environnement

Cette fonction est livrée désarmée (`TEMPO_RESET_ENABLED` absent ou différent de
`1`). L'installation, le déploiement et les timers ne l'appellent jamais. La
livraison de l'outil ne constitue pas une demande de suppression de données.
Les essais de validation concernent exclusivement des bases loopback jetables
suffixées `_test`, des fichiers privés et un adaptateur de service fictif.

L'exploitant arme explicitement la préparation dans `shared/env.<environnement>`
avec `TEMPO_RESET_ENABLED=1` et `TEMPO_RESET_RELEASE=<SHA exact de la release>`,
puis applique cette configuration au service concerné selon la procédure de
maintenance. Une seule organisation est acceptée. L'écran administrateur montre
la cible, l'administrateur conservé et l'effet sur l'identité partagée. Il exige
une réauthentification et la première confirmation. L'autorisation expire en
quinze minutes et son code secret est remis une seule fois ; il n'est conservé
ni dans une URL, ni dans les journaux, ni dans le navigateur après fermeture.

L'exécution est une commande opérateur ponctuelle sur le VPS, depuis le checkout
`repo-jobs` propre, correspondant exactement à `current/source-commit` et à la
release configurée. Cette concordance est revérifiée sous le verrou de maintenance. Elle lit les fichiers privés
existants `shared/env.<environnement>` et `shared/postgres/superuser.pw` (0600).
Le rôle `tempo_su` reste exclusivement dans cette commande ; aucun secret de
maintenance n'est transmis au serveur web. Les rôles runtime doivent être
non-superuser, propriétaires de leur propre base, sans appartenance au rôle
opérateur. Les gardes SQL protègent le chemin applicatif normal ; elles ne
prétendent pas résister à un administrateur de base compromis.

Inspection sans mutation :

```sh
bash deploy/vps/reset-environment.sh inspect --environment dev --request UUID_PUBLIC
```

La commande `execute` reçoit exclusivement sur son entrée standard un objet
JSON privé contenant `nonce` et `confirmation`. La deuxième confirmation exacte
est `REINITIALISER dev:tempo_dev` (adapter les deux composants à la cible affichée).
Ne pas mettre le code dans un argument shell, une variable exportée ou une
commande conservée dans l'historique. Exemple de saisie sans écho, sans fichier
intermédiaire et sans code secret dans l'historique :

```sh
python3 -c 'import getpass,json; print(json.dumps({"nonce":getpass.getpass("Code unique : "),"confirmation":getpass.getpass("Deuxième confirmation : ")}))' |
  bash deploy/vps/reset-environment.sh execute --environment dev --request UUID_PUBLIC
```

L'opérateur prend les verrous existants `maintenance.lock`, puis `backup.lock`.
Il refuse les timers/jobs Tempo armés ou actifs, arrête uniquement le service
cible et établit `CONNECTION LIMIT 0` pour sa seule base. Les connexions runtime
restantes de cette base sont terminées ; aucune connexion privilégiée inconnue
n'est tuée. Les autres bases et services restent accessibles. L'accès loopback,
le port SQL réel, l'OID de la base, le tenant, l'acteur, le schéma, le contenu et
la release sont revérifiés avant toute purge.

Sous cette barrière, il produit un dump PostgreSQL et une archive des uploads
exactement associés à la demande, puis restaure réellement le dump dans une
nouvelle base `_test` et extrait réellement les fichiers dans un répertoire
privé. Il compare le schéma, chaque ligne de chaque table, les séquences et les
empreintes de tous les fichiers. La restauration conserve le propriétaire runtime
et les ACL ; leurs valeurs normalisées, les enums, les politiques RLS, l'encodage
et la locale sont également confrontés. Le reçu vérifie que le rôle runtime et
PUBLIC n'ont pas EXECUTE sur les deux fonctions de maintenance. Un catalogue `pg_restore --list`, un checksum
seul ou une sauvegarde `latest` ne suffisent jamais. Les liens symboliques,
liens physiques, fichiers spéciaux et traversées de chemins sont refusés. Les
artefacts et reçus sont conservés dans `shared/reset-backups/<demande>/`, hors
rotation des sauvegardes ordinaires, avec une rétention minimale de 90 jours.
Aucune suppression automatique de ces preuves n'est installée.

Le commit SQL consomme atomiquement l'autorisation, conserve l'administrateur
et reconstruit le socle du tenant. Le journal durable passe à
`database_reset_uploads_pending`. Les uploads sont déplacés en quarantaine dans
le répertoire privé de l'opération, puis remplacés par un dossier vide. Après
vérification du socle et finalisation `completed`, la limite de connexion
initiale est rétablie et le service redémarre seulement s'il était actif avant.
Le journal, les migrations et les preuves restent conservés.

### Interruption et reprise

Une erreur après fermeture garde la cible fermée. Ne pas redémarrer le service
à l'aveugle ni relancer `execute`. Examiner le journal privé `operation.json`
et inspecter l'état durable en base :

```sh
bash deploy/vps/reset-environment.sh inspect --environment dev --request UUID_PUBLIC
bash deploy/vps/reset-environment.sh resume --environment dev --request UUID_PUBLIC
```

`resume` n'est accepté que si le commit SQL et le reçu correspondant sont établis.
Il vérifie les artefacts conservés, termine la quarantaine/finalisation et ne
rejoue jamais la purge. Une opération déjà terminée et rouverte est un no-op,
y compris si de nouveaux uploads ont été créés depuis. Une sauvegarde altérée
ou une cible incohérente interdit la réouverture.

Si le commit n'a pas eu lieu, utiliser explicitement `reopen` après diagnostic :

```sh
bash deploy/vps/reset-environment.sh reopen --environment dev --request UUID_PUBLIC
```

Cette commande exige un journal précommit et un état durable non consommé
(`prepared`, `expired` ou `cancelled`). Si un reçu de restauration existe, elle
revérifie aussi les artefacts et le contenu intégral de la base originale. Elle
ne supprime ni ne restaure aucune donnée. Un état inconnu ou contradictoire reste
fermé et nécessite une investigation opérateur. La nouvelle tentative destructive
exige ensuite une nouvelle préparation dans l'écran administrateur.

Pour reseeder, utiliser une nouvelle base `_test` entièrement vierge.
`TEMPO_DEV_SEED_FORCE` ne constitue plus un raccourci d’effacement.
