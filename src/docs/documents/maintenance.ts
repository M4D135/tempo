import type { DocDocument } from '../types';

export const maintenanceDocument: DocDocument = {
  slug: 'maintenance',
  label: 'Runbook de maintenance',
  audience: 'Exploitation (VPS)',
  summary: 'Installation, déploiement, sauvegardes, timers, diagnostic, incidents.',
  sections: [
    {
      id: 'du-territoire',
      title: 'Carte du territoire',
      blocks: [
        { kind: 'p', text: 'Tout ce qu’il faut pour installer, déployer, sauvegarder et diagnostiquer. Commandes données pour le VPS (compte `ddd`), valables ailleurs avec les chemins adaptés.' },
        {
          kind: 'code',
          lang: 'text',
          code: `~/apps/tempo/
├── repo-work/            # dépôt git de travail + node_modules (source des builds)
├── repo-jobs/            # checkout des tâches planifiées, aligné sur current après chaque déploiement validé
├── releases/<TS>/prod/   # builds standalone horodatés (rotation : 5 gardées)
├── current -> releases/… # release active (prod ET dev partagent l'artefact)
├── shared/
│   ├── env.prod env.dev env.staging  # variables par environnement (chmod 600)
│   ├── postgres/         # cluster PG 16 utilisateur, port 55440 + mots de passe
│   ├── uploads-prod/ -dev/
│   ├── backups/          # dumps quotidiens pg_dump (rétention 30 j)
│   └── maintenance.lock  # verrou anti-déploiements concurrents
└── incoming/`,
        },
        { kind: 'p', text: 'Services utilisateur systemd : `tempo-postgres` (55440), `tempo` (prod, 127.0.0.1:3400), `tempo-dev` (dev isolé, 3401), `tempo-staging` (préproduction isolée, 3402), `tempo-backup`, `tempo-accrual`, `tempo-closeout`, `tempo-reminders`, `tempo-attendance-reminders`, `tempo-email-outbox`, `tempo-offboarding-sweep`, `tempo-projection`, `tempo-retention`, `tempo-restore-test`, `tempo-alert@`, `caddy-shared-apply`. Le vhost `tempo.estrasse.fr` (Caddy partagé) route prod/dev/préproduction selon le cookie `tempo_runtime` posé par les endpoints `/__tempo/environment/*`.' },
      ],
    },
    {
      id: 'deployer',
      title: 'Déployer une nouvelle version',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `# Depuis le clone Mac jetable, après commit :
bash scripts/deploy-from-mac.sh`,
        },
        { kind: 'p', text: 'Le script pousse vers GitHub, vérifie le commit canonique, transfère un bundle Git incrémental contrôlé par SHA-256, impose un fast-forward strict du checkout VPS puis lance `install.sh`. Le transfert par bundle ne nécessite aucun identifiant GitHub sur le VPS.' },
        { kind: 'p', text: '`install.sh` prépare les trois environnements et contrôle le client Prisma, puis exige typecheck, lint, tests sur base éphémère et build. Les parcours navigateur desktop et mobile vérifient le standalone destiné à la release. Les migrations DEV et staging précèdent une sauvegarde restaurée de contrôle, puis la migration PROD. La bascule redémarre DEV → staging → PROD et vérifie les trois environnements ainsi que HTTPS ; un échec d’activation rétablit la release précédente et Caddy.' },
        { kind: 'p', text: 'Règles d’or :' },
        { kind: 'list', items: [
          'Le checkout doit être **propre** (`git status` vide) sinon l’install refuse.',
          'Ne jamais éditer une migration déjà appliquée en production.',
          'Un échec DEV n’interrompt pas la PROD encore active.',
        ] },
        { kind: 'p', text: '**Migrations en pratique** — créer une migration sur une base locale jetable suffixée `_test` :' },
        {
          kind: 'code',
          lang: 'bash',
          code: `pnpm db:start   # PostgreSQL embarqué 127.0.0.1:54330 (repo-work/.devdb)
TEMPO_ENV=dev DATABASE_URL="postgresql://tempo:tempo@127.0.0.1:54330/tempo_schema_test" \\
  pnpm exec prisma migrate dev --name <nom_snake_case>
git add prisma/migrations src/generated/prisma && git commit`,
        },
        { kind: 'p', text: 'Le déploiement suivant applique les migrations via `prisma migrate deploy` à DEV, staging puis PROD.' },
      ],
    },
    {
      id: 'sauvegardes',
      title: 'Sauvegardes et restauration',
      blocks: [
        { kind: 'list', items: [
          '`tempo-backup.timer` : sauvegarde à 00h30, 06h30, 12h30 et 18h30, heure de Paris, uniquement après activation, des trois bases et des uploads PROD, DEV et STAGING, avec sommes SHA-256 ; rétention locale de trente jours.',
          'Vérifier qu’un dump est lisible **sans restaurer** : `pg_restore --list <dump> | head` et contrôle de l’empreinte SHA-256 jointe.',
          'Restaurer dans une base vide, service cible arrêté, après contrôle du dump et de ses sommes. Refuser une destination contenant des données. Voir `docs/reconstruction-vps.md` ; aucun seed de production lors d’une restauration.',
          '`tempo-restore-test.timer`, après activation, restaure chaque semaine le dernier dump PROD de moins de quarante-huit heures dans une base temporaire et extrait les trois archives uploads correspondantes dans des dossiers isolés. Les checksums, racines, liens et tailles sont contrôlés ; aucun dossier actif n’est remplacé.',
          'Le hors site chiffré (`tempo-backup-offsite.timer`, quotidien 05h30) reste désactivé par défaut et exige une destination configurée ainsi qu’un transfert et un déchiffrement vérifiés. Le déploiement ne l’active pas. Voir le runbook mainteneur `docs/backup-offsite.md`.',
          'Rafraîchir DEV depuis PROD avec `deploy/vps/refresh-dev-from-prod.sh` : sessions, abonnements calendrier et file email sont purgés dans la base temporaire avant sa publication dans DEV.',
        ] },
      ],
    },
    {
      id: 'timers',
      title: 'Tâches planifiées métier',
      blocks: [
        { kind: 'p', text: 'Toutes les tâches sont désactivées par défaut. Leur activation se fait une par une dans Administration → Tâches automatiques, par l’administrateur plateforme sur PROD. Un passage manqué peut démarrer immédiatement à l’activation. Désactiver la planification ne coupe pas une exécution en cours. Le déploiement ne réactive aucun timer. Les erreurs restent visibles ; un arrêt volontaire ne crée pas d’alerte de retard.' },
        {
          kind: 'table',
          headers: ['Timer', 'Rôle', 'Horaire'],
          rows: [
            ['`tempo-accrual`', 'acquisition mensuelle des droits', 'mensuel'],
            ['`tempo-projection`', 'projection des soldes', 'mensuel'],
            ['`tempo-reminders`', 'pré-validations, annulations et raccourcissements : rattrapage J2/J5 ; préférences J1', 'quotidien'],
            ['`tempo-email-outbox`', 'livraison email, reprises et purge de l’historique technique', 'toutes les cinq minutes'],
            ['`tempo-shift-swap-expiry`', 'expiration des propositions d’échange invalides ou commencées', 'toutes les cinq minutes'],
            ['`tempo-attendance-reminders`', 'rappels de pointage (sessions restées ouvertes)', 'toutes les cinq minutes'],
            ['`tempo-backup`', 'sauvegarde des trois bases et des uploads', '00h30, 06h30, 12h30 et 18h30'],
            ['`tempo-backup-offsite`', 'copie chiffrée hors site des sauvegardes PROD, facultative : installée mais désactivée par défaut', 'quotidien 05h30'],
            ['`tempo-retention`', 'purge selon la politique de conservation configurée', 'quotidien 04h30'],
            ['`tempo-restore-test`', 'restauration isolée SQL et uploads', 'dimanche 04h30'],
            ['`tempo-dependency-audit`', 'Audit des dépendances sans mise à jour', 'lundi 07h15'],
            ['`tempo-logrotate`', 'Rotation des journaux techniques', 'toutes les quinze minutes'],
            ['`tempo-closeout`', 'clôture annuelle (reports/expirations)', '1er janvier 02h00'],
            ['`tempo-recharge`', 'crédite les occurrences arrivées à échéance des programmes de recharge, sans rattrapage rétroactif implicite', 'quotidien 01h45, désactivé à l’installation'],
            ['`tempo-offboarding-sweep`', 'cohérence des comptes désactivés', 'nuit 03h45'],
          ],
        },
        { kind: 'p', text: 'Supervision : chaque tâche TypeScript inscrit ses exécutions dans la table `JobRun` (début, fin, état, compteurs, code d’erreur technique ; aucune donnée personnelle), conservées 90 jours par `tempo-retention`. Le hub Administration affiche aux superadministrateurs un bandeau quand une tâche a échoué, s’est interrompue ou n’a pas tourné à l’heure prévue, avec la commande à lancer. Les cadences et marges viennent des minuteurs et sont tenues dans `src/server/domain/job-schedule.ts` : ajouter ou changer un minuteur impose de mettre cette table à jour (un test le vérifie). Les cinq tâches techniques, scripts shell (`tempo-backup`, `tempo-backup-offsite`, `tempo-restore-test`, `tempo-dependency-audit` et `tempo-logrotate`), n’écrivent pas dans `JobRun` : leur échec déclenche `tempo-alert@` et le test de restauration contrôle chaque semaine la sauvegarde locale.' },
        { kind: 'p', text: 'Alerte d’échec : `tempo-alert@` journalise l’unité en échec et crée une notification interne, une par unité et par heure, sans détail technique ni donnée personnelle. Elle va aux superadministrateurs actifs, qui voient le bandeau sur `/admin` ; seulement s’il n’existe aucun superadministrateur actif sur la plateforme, elle revient aux administrateurs actifs habilités à gérer les utilisateurs (`user.manage`) de chaque organisation.' },
        { kind: 'p', text: 'Les jobs métier utilisent des clés d’idempotence et l’audit. Le worker email traite au plus vingt-cinq tentatives par passage, après commit ; une reprise après acceptation SMTP peut produire un doublon. Le suivi se consulte dans Administration → Livraison des notifications ; le diagnostic détaillé est décrit dans `docs/email-delivery.md`.' },
      ],
    },
    {
      id: 'diagnostic',
      title: 'Diagnostic express',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `systemctl --user status tempo tempo-dev tempo-postgres --no-pager
curl -s http://127.0.0.1:3400/api/health   # {"environment":"prod",…}
curl -s http://127.0.0.1:3401/api/health   # {"environment":"dev",…}
tail -n 100 ~/apps/tempo/shared/log/tempo.log
tail -f ~/apps/tempo/shared/log/*.log`,
        },
        {
          kind: 'table',
          headers: ['Symptôme', 'Piste'],
          rows: [
            ['502 sur tempo.estrasse.fr', 'service `tempo` down ? Caddy : `systemctl --user status caddy-shared-apply` + vhosts.d'],
            ['Health OK mais page blanche', 'release incomplète : comparer `current/source-commit` et `git log`'],
            ['« Une maintenance Tempo est déjà en cours »', '`flock` occupé : un déploiement est en cours. Ne jamais supprimer `shared/maintenance.lock` : le noyau libère le verrou à la fin du processus, et supprimer le fichier permettrait deux déploiements simultanés. Attendre la fin, ou identifier le processus qui le tient (`fuser shared/maintenance.lock`).'],
            ['Migrations refusées', 'base de shadow/droits : vérifier `shared/postgres/*.pw` et que `prisma migrate deploy` passe à la main avec `DATABASE_URL` de l’env'],
            ['Lent après déploiement', 'premiers rendus (compilation runtime) ; sinon `journalctl` requêtes lentes'],
          ],
        },
      ],
    },
    {
      id: 'incident',
      title: 'Incident : retour arrière express',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `ls -1t ~/apps/tempo/releases | head -5
ln -sfn ~/apps/tempo/releases/<TS-précédente> ~/apps/tempo/current
systemctl --user restart tempo tempo-dev
bash ~/apps/tempo/current/deploy/vps/sync-jobs-checkout.sh   # tâches planifiées alignées sur la release rétablie
curl -s http://127.0.0.1:3400/api/health`,
        },
        { kind: 'callout', tone: 'warn', text: 'Si la release avait des migrations appliquées, le code précédent doit rester compatible (règle : migrations additives en priorité ; sinon restaurer le dump pré-release).' },
      ],
    },
    {
      id: 'recettes',
      title: 'Recettes ponctuelles',
      blocks: [
        { kind: 'p', text: '**Régénérer les captures** (vitrine et documentation, données fictives) :' },
        {
          kind: 'code',
          lang: 'bash',
          code: `pnpm db:start && DATABASE_URL=… TEMPO_DEV_SEED_FORCE=1 pnpm db:seed
TEMPO_ENV=dev DATABASE_URL=… PORT=3105 npx next start -p 3105 &
node scripts/capture-screens.mjs http://localhost:3105   # vitrine
npx tsx scripts/capture-docs.ts                          # documentation`,
        },
        { kind: 'p', text: '(Les scripts refusent toute URL non locale et utilisent Chrome système. La documentation se régénère aussi via `scripts/capture-docs.ts`, sur la base de dev uniquement.)' },
        { kind: 'p', text: '**Accorder une permission à un rôle existant en prod** (les rôles administrés sont souverains, l’applicateur ACL ne les écrase pas) :' },
        {
          kind: 'code',
          lang: 'sql',
          code: `-- lecture avant, écriture après vérification
SELECT permissions FROM "AclRole" WHERE name='Employé' AND "organizationId"=…;
UPDATE "AclRole" SET permissions = … WHERE …;`,
        },
        { kind: 'p', text: 'Puis journaliser l’opération dans l’audit interne.' },
        { kind: 'p', text: '**Suspendre une planification** : désactiver la tâche dans Administration → Tâches automatiques. Ne pas arrêter PostgreSQL pour suspendre un traitement.' },
        { kind: 'p', text: '**Rendre à leur auteur les demandes transférées par l’ancien offboarding** (opération ponctuelle, rejouable sans effet). `scripts/repair-transferred-requests.ts` rend au partant les demandes que détient encore le destinataire du transfert : seul le titulaire change, chaque demande reçoit un événement `transfer_reverted` et chaque organisation concernée un audit `leave_request.transfer_reverted` qui ne contient que des comptes. Les demandes liées à des écritures de solde, à une pré-validation en attente ou à un relais, celles dont la personne d’origine est introuvable ou a vu son compte supprimé, et celles dont le titulaire a changé, sont comptées et laissées telles quelles : à traiter à la main. Procédure détaillée : `docs/maintenance.md`.' },
        { kind: 'list', ordered: true, items: [
          'Sauvegarde : `systemctl --user start tempo-backup.service`, puis vérifier le dump du jour.',
          'Simulation, sans écriture : la commande ci-dessous, cible confirmée par `TEMPO_CONFIRM_TRANSFER_REPAIR=prod`. Lire les comptes : demandes à rendre, demandes laissées et motif.',
          'Écriture : la même commande suivie de `--apply`.',
          'Vérification : une nouvelle simulation annonce 0 demande à rendre ; l’audit `leave_request.transfer_reverted` donne les comptes. Retour arrière : restaurer la sauvegarde de l’étape 1.',
        ] },
        {
          kind: 'code',
          lang: 'bash',
          code: `(
  cd "$HOME/apps/tempo/repo-jobs"
  DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.prod" TEMPO_CONFIRM_TRANSFER_REPAIR=prod pnpm exec tsx scripts/repair-transferred-requests.ts
)`,
        },
      ],
    },
    {
      id: 'interdits',
      title: 'Ce qu’on ne fait jamais',
      blocks: [
        { kind: 'list', items: [
          'Rien n’écoute au-delà du vhost : PostgreSQL et les processus Node restent sur 127.0.0.1, aucun port applicatif supplémentaire ne s’ouvre.',
          'Pas d’édition de migration appliquée, pas de `db push` en prod.',
          'Pas de suppression de release sous `current`.',
          'Pas de mot de passe en clair dans les tickets : les provisoires passent par un canal à usage unique, tout le reste vit dans `shared/postgres/*.pw` (chmod 600).',
        ] },
      ],
    },
  ],
};
