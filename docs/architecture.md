# Architecture

Tempo est un monolithe modulaire Next.js 16 (App Router) auto-hébergé, avec PostgreSQL
comme unique source de vérité. La logique métier vit dans des modules purs et testés,
jamais dans les composants React.

## Couches

```
src/lib/            utilitaires purs (dates civiles ISO, fériés français, CSV sûr)
src/server/domain/  moteur métier PUR — aucune I/O, couvert par Vitest
  duration.ts       calcul de durée (rythmes en demi-journées, fériés, bornes matin/après-midi)
  balance.ts        grand livre : somme signée de transactions immuables, granularité 0,5
  state.ts          machine à états des demandes (transitions explicites uniquement)
  workflow.ts       matérialisation de la chaîne d'approbation (manager → n+2/admin, délégations)
  coverage.ts       simulation de couverture (équipe, compétences critiques, périodes sensibles)
  team-membership.ts    rattachements principaux/secondaires et fenêtres de validité
  rest-planning.ts      repères explicables de repos, sans diagnostic médical
src/server/services/ orchestration : transactions Prisma sérialisables + audit + notifications
src/server/         auth (sessions DB), autorisation, helpers API problem+json, uploads
src/app/            pages (server components), server actions, routes /api/v1
src/components/     design system Tempo (tokens CSS variables, clair/sombre)
```

## Flux d'une demande

1. **Création** (`createRequest`) : durée calculée, état `DRAFT`.
2. **Soumission** (`submitRequest`, transaction sérialisable) : recalcul de la durée,
   contrôles de politique (prévenance, durée max, commentaire), anti-chevauchement,
   simulation de couverture (mode BLOCK ⇒ refus), vérification de solde puis
   **RESERVATION** par exercice de congés, matérialisation des étapes d'approbation,
   notification du premier approbateur, événement d'audit. État `PENDING`.
3. **Décision** (`decideRequest`) : verrouillage optimiste par `version` — une décision
   sur une version périmée est refusée (409). Approbation finale ⇒
   RESERVATION_RELEASE + CONSUMPTION ; rejet/modification ⇒ RESERVATION_RELEASE.
4. **Annulation d'une demande approuvée** : `CANCELLATION_PENDING` → décision →
   RESTITUTION des consommations.
5. Chaque étape écrit `LeaveRequestEvent` (chronologie utilisateur), `AuditEvent`
   (journal administrateur) et des `Notification` idempotentes (clé `sourceKey`).

## Concurrence

- Toutes les mutations sensibles s'exécutent dans `db.$transaction(..., Serializable)`
  avec relance automatique sur conflit de sérialisation (P2034, 3 tentatives).
- `LeaveRequest.version` est incrémenté à chaque mutation ; les décisions transmettent
  la version lue et échouent proprement si la demande a changé entre-temps.
- Les réservations empêchent deux demandes simultanées de dépenser le même solde.

## Choix assumés

- **Dates civiles en chaînes `YYYY-MM-DD`** : une date de congé n'est pas un instant ;
  aucune conversion de fuseau ne peut la déplacer. Les horodatages techniques restent UTC.
- **Quantités en nombres JS** : la granularité imposée est la demi-journée, et les
  multiples de 0,5 sont exacts en flottant binaire. La base stocke du `Decimal(8,2)`.
- **Rôles ACL cumulables** : Administration est un rôle applicatif, Manager un rôle
  d’encadrement d’équipe. Ils sont indépendants et peuvent être attribués ensemble.
  L’ancien enum `User.role` n’est conservé que pour la compatibilité des données ;
  dans une organisation initialisée en ACL, il n’accorde aucun droit à lui seul.
- **Une politique active par type d'absence** (pas de PolicyAssignment par équipe/site
  en v1) — documenté comme limite.
- **Prisma 7 + driver adapter pg** : client TypeScript généré dans `src/generated/prisma`.
- **Postgres embarqué en dev** (`pnpm db:start`, port 54330) : aucun Docker requis.
- **Multi-tenant applicatif** : toutes les lectures et mutations sont bornées à
  `organizationId`. Les privilèges plateforme sont explicites et ne sont jamais
  déduits du rôle Administration.
- **Deux environnements stricts** : `TEMPO_ENV=dev` cible uniquement la base de
  développement et `TEMPO_ENV=prod` uniquement `tempo_prod`. Aucun basculement ne
  modifie la connexion Prisma d’un processus en cours.
- **Multi-équipe** : un utilisateur possède une équipe principale et peut avoir des
  rattachements secondaires datés. Le calendrier, les validations, la couverture et
  les exports calculent le périmètre actif sur la fenêtre demandée.

## Frontière actuelle du multicompte

Plusieurs organisations peuvent coexister en base. Aucun cycle commercial ou
provisionnement autonome n’est exposé dans l’application. Une même identité ne peut
toutefois pas encore appartenir à plusieurs organisations : `User.email` reste
globalement unique et `User.organizationId` porte le tenant. L’étape suivante est une
identité globale `Account` reliée à plusieurs `OrganizationMembership`, avec choix
d’espace à la connexion.

## Nouveautés d'architecture (août 2026)

- **ACL par compte (`UserPermissionOverride`)** : surcharges ALLOW/DENY
  appliquées après la résolution des rôles dans `src/server/acl/engine.ts`
  (`applyPermissionOverrides`). Une seule surcharge par (compte, permission) ;
  clés hors catalogue ignorées ; `isSuperAdmin` bypass documenté. Toute la
  protection existante (gardes de pages/actions/API) en profite sans
  modification : elle lit `getEffectivePermissions`.
- **Responsabilités d'équipe négociées (`TeamResponsibilityRequest`)** :
  machine à états PENDING → ACCEPTED/DECLINED/CANCELLED portée par
  `src/server/services/team-assignment.ts`. L'acceptation passe par un
  `updateMany` conditionnel (`managerId = fromManager`) : la garde
  concurrente vit dans la base, pas dans le code appelant.
- **Centre de pilotage (`/pilotage`)** : page serveur pure ; l'agrégation de
  présence réutilise `classifyPresenceHalf` (domaine) sur les membres du
  périmètre (gérés ∪ co-gérés, élargi au tenant pour les droits « any »).
  Graphiques SVG générés serveur — zéro dépendance, zéro JS client.
- **Surfaces d'administration partagées (`src/components/admin-surfaces.tsx`)** :
  définition unique des tuiles (permission requise) consommée par /admin et
  par les raccourcis du pilotage — impossible de diverger.
- **Vacances scolaires** : catalogue officiel pur embarqué
  (`src/server/domain/school-holidays.ts`, zones A/B/C 2025-2028 et Corse
  2025-2027) ; contrôle de fraîcheur par `pnpm school-holidays:check` contre
  l'Open Data du ministère puis synchronisation idempotente au déploiement par
  `pnpm school-holidays:sync`, sans dépendance réseau au runtime ;
  persistance par période (`SchoolHolidayPeriod`) unique par
  (organisation, nom, début) ; le rendu calendrier teinte les jours et ne
  décompte rien.
- **Modules optionnels** : interrupteurs tenant en colonnes explicites
  (`messagingEnabled`, `schoolHolidaysZone`, `dailyMessagesEnabled`) —
  fail-closed, gardes serveur ET redirections côté pages.
- **SSO OIDC (`src/server/oidc.ts`)** : module sans dépendance (node:crypto) ;
  découverte + JWKS mémoires avec TTL ; état signé HMAC dans un cookie
  court ; PKCE S256. Les routes `/api/auth/oidc/*` n'écrivent en base que
  `Session` + `AuditEvent`.
- **Bandeau LED personnalisable** : la validation (hex, plages, enums) vit
  dans le domaine (`normalizeDailyMessageAppearance`) ; la résolution au
  rendu (contraste réel, piles de polices) est pure et testée
  (`resolveLedStyle`) — un choix illisible retombe sur l'encre calculée.
