import type { DocDocument } from '../types';

export const architectureDocument: DocDocument = {
  slug: 'architecture',
  label: 'Architecture technique',
  audience: 'Développeurs',
  summary: 'Couches, moteur métier, grand livre, ACL, multi-tenant.',
  sections: [
    {
      id: 'monolithe',
      title: 'Un monolithe modulaire auto-hébergé',
      blocks: [
        { kind: 'p', text: 'Tempo est un monolithe modulaire Next.js (App Router) auto-hébergé, avec PostgreSQL comme unique source de vérité. La logique métier vit dans des modules purs et testés, jamais dans les composants React ; l’interface n’autorise rien, le serveur décide tout.' },
      ],
    },
    {
      id: 'couches',
      title: 'Couches',
      blocks: [
        {
          kind: 'code',
          lang: 'text',
          code: `src/lib/            utilitaires purs (dates civiles ISO, fériés français, CSV sûr,
                    préférences, ambiances visuelles)
src/server/domain/  moteur métier PUR — aucune I/O, couvert par Vitest
  duration.ts       calcul de durée (rythmes en demi-journées, fériés, bornes)
  balance.ts        grand livre : somme signée de transactions immuables
  state.ts          machine à états des demandes (transitions explicites)
  workflow.ts       chaîne d'approbation (manager → n+2/admin, délégations)
  coverage.ts       simulation de couverture (équipe, compétences, périodes)
  team-membership.ts    rattachements principaux/secondaires datés
  rest-planning.ts      repères explicables de repos
  risk-windows.ts       fenêtres à risque de la vue Année
  closeout.ts           clôture annuelle (report/expiration, pur)
  french-holidays.ts    générateur officiel des fériés (zones françaises)
  school-holidays.ts    catalogue officiel des vacances scolaires
  daily-messages.ts     sélection du jour + normalisation d'apparence LED
src/server/services/ orchestration : transactions sérialisables + audit + notifications
src/server/acl/     moteur de permissions (rôles + surcharges individuelles)
src/server/oidc.ts  fédération OIDC sans dépendance (node:crypto)
src/app/            pages (composants serveur), actions serveur, routes /api/v1
src/components/     design system (tokens CSS, clair/sombre) + coquille`,
        },
      ],
    },
    {
      id: 'modele',
      title: 'Modèle de données',
      blocks: [
        { kind: 'p', text: 'Le schéma Prisma se lit comme la carte du domaine — un modèle par ligne :' },
        {
          kind: 'table',
          headers: ['Aire', 'Modèles'],
          rows: [
            ['Tenant & comptes', 'Organization (tenant racine, settings JSON, interrupteurs de modules) · User (email unique, préférences calendrier, avatar, anniversaire privé, manager, équipe principale, site, rythme, drapeau plateforme) · Session (hash du token) · AccountRequest (demandes publiques).'],
            ['Structure', 'Site (agences, géolocalisation, calendrier férié) · Team · TeamMembership (rattachements datés) · TeamRuleEditor (co-gestion) · TeamResponsibilityRequest (cessions négociées) · WorkSchedule (rythmes sept jours).'],
            ['Demandes', 'LeaveRequest (dates civiles + parties de journée, version) · ApprovalStep (étapes matérialisées, délégations) · LeaveRequestEvent (chronologie) · Delegation · SensitivePeriod.'],
            ['Comptabilité', 'LeaveType (confidentialité, comptage pause) · LeavePolicy (politiques datées) · LeaveBalanceAccount (compte par période, verrouillable/gelable) · LeaveBalanceTransaction (grand livre immuable) · BalanceAdjustmentRequest · CloseoutRun.'],
            ['Calendrier & convivialité', 'HolidayCalendar/Holiday · SchoolHolidayPeriod · TeamEventType/TeamEvent (récurrences) · CalendarSubscription (ICS révocable) · DailyMessage/DailyMessageConfig · Message (messagerie) · Notification (idempotentes par clé) · AuditEvent.'],
            ['Autorisation', 'AclRole (grade/applicatif) · UserAclRole · UserPermissionOverride (ALLOW/DENY) · Skill/UserSkill (compétences critiques).'],
          ],
        },
      ],
    },
    {
      id: 'flux',
      title: 'Flux d’une demande',
      blocks: [
        { kind: 'list', ordered: true, items: [
          '**Création** : durée calculée, état Brouillon, événement de chronologie.',
          '**Soumission** (transaction sérialisable) : recalcul systématique de la durée (le rythme ou les fériés ont pu changer) ; contrôles dans l’ordre — politique (prévenance, durée maximale), anti-chevauchement (tolérance des demi-journées complémentaires en bord de jour), couverture (bloquante ⇒ refus), **suffisance de solde par période** puis réservation par compte ; matérialisation des étapes d’approbation ; notification idempotente du premier approbateur ; audit.',
          '**Décision** : verrouillage optimiste par version ; à l’approbation finale — re-contrôle de couverture, recalcul de la durée, libération du net réservé puis consommation sur la durée effective ; au refus ou à la demande de modifications — libération idempotente.',
          '**Annulation / raccourcissement** : même rigueur — décision, restitution exacte des jours non pris, chronologie et notifications à chaque étape.',
        ] },
        { kind: 'p', text: 'Chaque étape écrit trois traces : événement utilisateur (chronologie), événement d’audit (administration), notifications idempotentes par clé de source — un même événement ne notifie jamais deux fois.' },
      ],
    },
    {
      id: 'concurrence',
      title: 'Concurrence et intégrité',
      blocks: [
        { kind: 'list', items: [
          'Toutes les mutations sensibles s’exécutent en transactions **sérialisables** avec relance automatique sur conflit (trois tentatives).',
          'Verrouillage optimiste : la version de la demande est vérifiée à chaque décision ; les étapes d’approbation portent la version qui les a créées.',
          'Les réservations empêchent deux demandes simultanées de dépenser le même solde ; les restitutions sont idempotentes par clé de source.',
          'Les cessions d’équipe portent leur garde concurrente **en base** (le cédant doit toujours être responsable au moment de la décision).',
        ] },
      ],
    },
    {
      id: 'autorisation',
      title: 'Autorisation et multi-tenant',
      blocks: [
        { kind: 'list', items: [
          '**Trois étages** : rôles par organisation (grades hiérarchiques — seul le niveau maximal compte — et responsabilités applicatives cumulables), puis surcharges individuelles ALLOW/DENY (une par compte et permission, refus prioritaire), résolues par des permissions effectives mises en cache par requête.',
          'Le compte plateforme (`isSuperAdmin`) contourne explicitement l’ACL ; ce contournement est documenté, unique, et le compte n’est administrable que par un autre compte plateforme.',
          '**Multi-tenant applicatif** : toutes les lectures et mutations sont bornées à l’organisation authentifiée ; un identifiant fourni par le navigateur ne définit jamais le tenant ni le périmètre de gestion.',
          '**Deux environnements stricts** : chaque processus porte son environnement et sa base — aucun basculement ne modifie la connexion d’un processus vivant.',
        ] },
      ],
    },
    {
      id: 'transverses',
      title: 'Fonctionnalités transverses',
      blocks: [
        { kind: 'list', items: [
          '**Modules optionnels** : interrupteurs d’organisation en colonnes explicites — fail-closed, gardes serveur et redirections côté pages.',
          '**Sélection du message du jour** : hash stable — même message toute la journée civile, redémarrages compris ; l’apparence LED est validée dans le domaine et sa garde de contraste est pure et testée.',
          '**Ambiances visuelles** : résolution pure du moment de l’année (férié du calendrier, vacances scolaires, jours spéciaux, saison astronomique) ; le rendu est cent pour cent CSS, déterministe côté serveur, sans JavaScript client.',
          '**Vue Année** : le serveur calcule l’année civile et détecte les fenêtres à risque (moteur pur) ; le composant client ne reçoit que des données sérialisables — jamais de fonctions en props.',
          '**SSO OIDC** : module sans dépendance ; découverte et clés en mémoire avec TTL, état signé dans un cookie court, PKCE obligatoire.',
          '**Surfaces partagées** : les tuiles d’administration et les raccourcis du pilotage viennent d’une définition unique (permission requise par tuile) — impossible de diverger entre deux écrans.',
        ] },
      ],
    },
    {
      id: 'api',
      title: 'API et intégrations',
      blocks: [
        { kind: 'list', items: [
          '**API interne** : les routes sous `/api/v1` suivent le format problem+json (statut, titre, message, code d’erreur stable) ; authentification par session, autorisation revérifiée par route, origine contrôlée.',
          '**Exports** : CSV (demandes, soldes, audit) avec neutralisation des formules ; ICS authentifié et **flux ICS révocable par jeton** (un seul actif par utilisateur, périmètre recalculé à chaque requête — une rétrogradation de droits réduit le flux immédiatement).',
          '**SSO** : points d’entrée de démarrage et de rappel OIDC ; échecs redirigés vers la connexion avec messages génériques.',
          '**Santé** : `/api/health` décrit l’environnement du processus — c’est la sonde des déploiements.',
        ] },
      ],
    },
    {
      id: 'choix',
      title: 'Choix assumés',
      blocks: [
        { kind: 'list', items: [
          '**Dates civiles en chaînes `YYYY-MM-DD`** : une date de congé n’est pas un instant ; aucune conversion de fuseau ne peut la déplacer. Les horodatages techniques restent UTC.',
          '**Quantités en nombres JS** : la granularité imposée est la demi-journée, exacte en binaire ; la base stocke du décimal fixe.',
          '**Rôles ACL cumulables** : l’administration est une responsabilité applicative, le management un grade d’encadrement ; l’ancien champ de rôle n’accorde plus aucun droit à lui seul.',
          '**Une politique active par type d’absence** — pas de politique par équipe ni par site : limite documentée.',
          '**Client Prisma généré et committé** : le déploiement régénère et vérifie — une divergence fait échouer l’installation.',
          '**PostgreSQL embarqué en développement** : aucun conteneur requis pour travailler.',
          '**Multi-équipe** : équipe principale + rattachements secondaires datés ; calendrier, validations, couverture et exports calculent le périmètre actif sur la fenêtre demandée.',
        ] },
      ],
    },
    {
      id: 'multicompte',
      title: 'Frontière actuelle du multicompte',
      blocks: [
        { kind: 'p', text: 'Plusieurs organisations peuvent coexister en base, et tous les traitements par lots les parcourent. Une même identité ne peut toutefois pas encore appartenir à plusieurs organisations : l’email reste globalement unique. L’étape suivante est une identité globale reliée à plusieurs adhésions, avec choix d’espace à la connexion.' },
      ],
    },
  ],
};
