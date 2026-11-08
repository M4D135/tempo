# Contexte commun pour la rédaction des specs Tempo

> Injecté en amont de chaque prompt de génération. Rédigé une fois pour
> garantir cohérence du vocabulaire, des références au schéma et des
> conventions de format entre les 10 specs.

## Produit

**Tempo** — application de gestion des congés du Service SAUGE.
- Production : `https://tempo.estrasse.fr` (port interne 3400).
- Développement : même URL, choix « Développement » à la connexion ; Caddy
  route le cookie HttpOnly vers `tempo-dev.service` (port interne 3401) et la
  base isolée `tempo_dev`.
- Préproduction : même URL, choix « Préproduction » à la connexion ; routage
  HttpOnly vers `tempo-staging.service` (3402) et `tempo_staging`.
- Aucun basculement Prisma dynamique : les trois processus sont épinglés sur
  leurs propres `TEMPO_ENV`, `DATABASE_URL`, uploads et cookie de session.
- Stack : Next.js 16, React 19, TypeScript, Prisma 7, PostgreSQL, pnpm,
  services systemd utilisateur, Caddy en reverse proxy HTTPS.

## Organisation de la production réelle

- 24 utilisateurs actifs, 947 demandes/absences, 47 demi-journées,
  923,5 jours comptabilisés, 4 profils ACL système, 2 super-admins
  (`admin@estrasse.fr`, `stephane.m@tempo.local`).

## Conventions impératives (toutes specs)

1. **Références au schéma réelles uniquement.** Citer les vraies énumérations,
   modèles et champs ci-dessous. Ne jamais inventer de table ni de champ.
2. **Date civile ISO `YYYY-MM-DD`** partout pour les dates métier — jamais de
   timestamp pour une date civile (`Holiday.date`, `LeaveRequest.startDate`,
   `LeaveBalanceTransaction.effectiveDate`, etc.).
3. **Idempotence obligatoire** pour tout batch/job/clôture : un même traitement
   rejoué ne doit pas créer de doublon ni de dérive. Indiquer la clé
   d'idempotence retenue.
4. **Audit systématique** : toute action métier écrit un `AuditEvent`
   (`action`, `subjectType`, `subjectId`, `actorId`, `data`).
5. **Verrouillage optimiste** sur les décisions (`LeaveRequest.version` et
   `ApprovalStep.requestVersion`).
6. **Sécurité** : `passwordHash` n'est jamais en session (`SafeUser =
   Omit<User, 'passwordHash'>`) ; les décisions passent par le moteur ACL
   (`src/server/acl/engine.ts`), `User.role` n'est que cosmétique.
7. **Permissions** : catalogue dans `src/server/acl/permissions.ts`, profils
   système dans `src/server/acl/profiles.ts`.
8. **Tests** : préciser la stratégie (unit `vitest`, e2e `playwright` dans
   `tests/e2e/`, benchmark services `scripts/benchmark.ts`). Aucun test ne doit
   toucher `tempo_prod` ni recevoir `env.prod`.
9. **Français**, ton factuel,markdown GFM, titres `##`, exemples de code en
   blocs typés `ts` / `sql` / `bash`.

## Schéma Prisma — éléments pertinents (résumé fidèle)

### Énumérations

```
Role            = EMPLOYEE | MANAGER | ADMIN | AUDITOR  (cosmétique)
UserStatus      = ACTIVE | DISABLED
RuleMode        = OFF | WARN | BLOCK
LeaveUnit       = DAYS | HOURS
PrivacyLevel    = PUBLIC | MASKED | SENSITIVE
BalanceTransactionType =
  ALLOCATION | ACCRUAL | CARRYOVER | ADJUSTMENT | RESERVATION |
  RESERVATION_RELEASE | CONSUMPTION | RESTITUTION | EXPIRATION | MIGRATION
LeaveRequestStatus =
  DRAFT | PENDING | CHANGES_REQUESTED | APPROVED | REJECTED |
  CANCELLATION_PENDING | CANCELLED
DayPart         = FULL | MORNING | AFTERNOON
ApprovalStepStatus = PENDING | APPROVED | REJECTED | OBSOLETE
CalendarSubscriptionScope = OWN | TEAM | FULL
AccountRequestStatus = PENDING | APPROVED | REJECTED
```

### Modèles clés

- **Organization** : `slug @unique`, `locale`, `timezone`, `settings Json`.
- **User** : `email @unique`, `role Role`, `status UserStatus`, `passwordHash`,
  `managerId` (auto-référence « Hierarchy »), `primaryTeamId`, `siteId`,
  `workScheduleId`, `notifyDecisions/notifyApprovals/notifyReminders Boolean`,
  `deactivatedAt DateTime?`, `isSuperAdmin Boolean`.
- **Team** : `managerId`, `color`, `minimumAvailable Int` (0 = désactivé),
  `coverageMode RuleMode @default(WARN)`, `active`.
- **TeamMembership** : `startDate?`, `endDate?`, `@@unique([teamId, userId])`.
- **Skill** : `criticality` (1/2/3), `minimumAvailable Int`, `mode RuleMode`.
- **WorkSchedule / WorkScheduleDay** : `weekday` ISO 1..7, `working`,
  `morningWorking`, `afternoonWorking`.
- **Holiday / HolidayCalendar / Site** : un site rattache un `HolidayCalendar`.
- **LeaveType** : `code @unique(org)`, `unit LeaveUnit`, `privacyLevel`,
  `requiresBalance`, `active`.
- **LeavePolicy** : `balanceRequired`, `allowNegative`, `negativeLimit`,
  `reserveOnSubmit`, `minimumNoticeDays`, `maximumConsecutiveDays?`,
  `extraApprovalThresholdDays?`, **`carryoverLimit Decimal?`** (null = illimité,
  0 = aucun report), `requireComment`, `active`.
- **LeaveBalanceAccount** : `@@unique([userId, leaveTypeId, periodStart])`.
  Clé naturelle = (user, type, début de période).
- **LeaveBalanceTransaction** : `type BalanceTransactionType`,
  `quantity Decimal` (signée : réservations/consommations négatives),
  `effectiveDate` ISO, `reason`, `requestId?`, `createdById?`.
- **LeaveRequest** : `startPart/endPart DayPart` (FULL/MORNING/AFTERNOON, la
  demi-journée isolée vaut start==end==MORNING ou AFTERNOON),
  `chargedQuantity Decimal`, `status`, `policyId?`, `backupUserId?`,
  `submittedAt?`, `decidedAt?`, `version Int @default(1)` (verrou optimiste).
- **LeaveRequestEvent** : `type String`, `actorId?`, `data Json` (journal
  d'événements de la demande).
- **ApprovalStep** : `sequence`, `approverUserId`, `delegatedFromUserId?`,
  `status ApprovalStepStatus`, `actedById?`, `actedAt?`, `requestVersion`.
- **Delegation** : `delegatorId`, `delegateId`, `startsAt/endsAt DateTime`,
  `active Boolean`.
- **SensitivePeriod** : `mode RuleMode`, `startDate/endDate` ISO, liée à
  zéro ou plusieurs équipes.
- **Message** : `senderId`, `recipientId?`, `subject`, `body`, `sentAt?`,
  `readAt?`.
- **Notification** : idempotente par `@@unique([userId, sourceKey])`.
- **AuditEvent** : `action`, `subjectType`, `subjectId?`, `actorId?`, `data Json`.
- **ImportJob / ImportRowIssue (héritage de schéma)** : tables conservées pour
  l’historique des anciennes reprises, sans page, action, route API ni service
  d’import dans l’application.

### Couverture existante (`src/server/domain/coverage.ts`)

`simulateForUser(userId, start, end, excludeRequestId?, tx?)` calcule la
couverture par équipe et par compétence pour une plage. Retourne
`{ blocked: boolean, alerts: { level: 'block'|'warn'|'info', message }[] }`.
Aujourd'hui **invoqué uniquement à la soumission** (`leave-requests.ts:314`),
pas à l'approbation.

### Clôture existante (`src/server/services/closeout.ts` + `domain/closeout.ts`)

- `closeYear(organizationId, year, actorId)` — idempotente par compte :
  un `CARRYOVER` déjà existant sur le compte N+1 à la même `effectiveDate`
  (01/01) fait sauter le compte. Émet `EXPIRATION` sur N (selon
  `LeavePolicy.carryoverLimit`) puis `CARRYOVER` sur N+1. Script exposé :
  `scripts/close-year.ts [année]` (défaut : N-1).
- **Pas encore câblé à un déclencheur automatique** (cron / job planifié /
  action admin UI), pas de notion de période CP configurable
  (01/06→31/05 etc.), pas d'aperçu à effetif constant avant clôture réelle.

### Notifications (`src/server/services/notify.ts`)

`notify({ userId, type, title, body?, actionUrl?, sourceKey? }, tx?)` —
idempotente, respecte `notifyDecisions` / `notifyApprovals`.
**`notifyReminders` existe sur `User` mais n'est consommé par aucun job de
relance aujourd'hui.**

## Liste des 10 chantiers à spécifier

Chaque spec vit dans `docs/specs/NN-slug.md` (NN = numéro à 2 chiffres).
Priorité issue de la relève du 2026-07-27 (section 16) :

| #  | Slug                              | Priorité | État code réel                                     |
|----|-----------------------------------|----------|----------------------------------------------------|
| 01 | cloture-annuelle                  | P0       | `closeout.ts`+`close-year.ts` existent, à câbler   |
| 02 | offboarding                       | P0       | Aucun traitement, seulement `status=DISABLED`      |
| 03 | annulation-garde-temporelle       | P0       | `state.ts` existe, garde + partielle manquantes    |
| 04 | couverture-recheck-approbation    | P1       | `coverage.ts` à la soumission seulement            |
| 05 | rappels-automatiques              | P1       | `notify()` prêt, aucun job de relance              |
| 06 | delegations-ui                    | P1       | `Delegation` utilisé en workflow, pas d'UI manager |
| 07 | acquisition-eau-accrual           | P2       | Enum `ACCRUAL` + réf. `balance.ts`, pas de job     |
| 08 | acl-decisions                     | P2       | Moteur OK, `User.role` encore lu pour décider      |
| 09 | periodes-cp-configurables         | P2       | `periodStart/End` fixe sur le compte               |
| 10 | projection-jours-perdus           | P3       | Rien                                               |

## Format standard d'une spec

Chaque spec suit ce plan :

```markdown
# NN — Titre court

**Statut** : Brouillon | En revue | Verrouillé
**Priorité** : P0 | P1 | P2 | P3
**Dernière mise à jour** : 2026-07-27

## 1. Contexte et motivation
## 2. Objectifs (et non-objectifs)
## 3. État actuel du code
## 4. Décisions de conception
## 5. Modèle de données (changements Prisma)
## 6. Règles métier détaillées
## 7. Interface utilisateur
## 8. API / Server actions
## 9. Job / batch / cron (si applicable)
## 10. Sécurité et ACL
## 11. Idempotence et reprise sur échec
## 12. Tests
## 13. Migration de données
## 14. Risques et mitigations
## 15. Critères d'acceptation (DoD)
## 16. Décisions ouvertes (à trancher avec David)
```

Si une section n'est pas pertinente, l'indiquer explicitement (« N/A — pas de
changement de schéma ») plutôt que de l'omettre : la structure reste stable
d'une spec à l'autre.
