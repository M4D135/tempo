# 09 — periodes-cp-configurables

**Statut** : Livré (2026-07-28)
**Priorité** : P2  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Les soldes de congés sont actuellement calculés sur une période calendaire fixe (`01-01` → `31-12`). Certaines conventions collectives françaises utilisent une période glissante (`01-06` → `31-05`). L’impossibilité de changer la période entraîne :

* des incohérences entre la règle de report (`LeavePolicy.carryoverLimit`) et la période réellement appliquée,
* des difficultés de migration lors d’un changement de convention,
* une charge manuelle pour les administrateurs qui doivent ajuster les dates de clôture.

## 2. Objectifs (et non-objectifs)

**Objectifs**  
- Permettre à chaque organisation de définir une période de congés (début mois/jour, fin calculée).  
- Faire en sorte que le calcul du `periodStart`/`periodEnd` des comptes `LeaveBalanceAccount` utilise cette configuration.  
- Autoriser l’évolution temporelle d’un `LeavePolicy` (ex. changement de `carryoverLimit` en cours d’année).  
- Conserver la rétro‑compatibilité avec les comptes déjà créés (période `01-01`).  
- Auditer toute modification de la configuration.  

**Non‑objectifs**  
- Gestion de périodes différentes par site ou équipe (hors périmètre).  
- Refactorisation complète du module de clôture (hors adaptation à la nouvelle période).  

## 3. État actuel du code
- `LeaveBalanceAccount.periodStart` est une chaîne ISO `YYYY-MM-DD` fixée à `01-01` de l’année.  
- `Organization.settings` est un champ JSON libre, aucune clé liée aux périodes de congés.  
- `scripts/close-year.ts` et `src/server/services/closeout.ts` codent en dur `periodStart = ${year}-01-01`.  
- Aucun mécanisme de versionnage de `LeavePolicy`.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Stocker la configuration de période dans `Organization.settings.leavePeriod = { startMonth: Int (1‑12), startDay: Int (1‑31) }` | Utilise déjà le champ JSON, évite migration de table, compatible avec les organisations existantes. | Créer une table `LeavePeriod` historisée – complexité supplémentaire et duplication du JSON déjà présent. |
| Ajouter `validFrom` et `validTo` (type `Date?`) à `LeavePolicy` | Permet de faire évoluer les règles (ex. `carryoverLimit`) sans toucher les comptes historiques. | Créer une table `LeavePolicyVersion` – surcharge de requêtes et besoin de jointures supplémentaires. |
| Centraliser le calcul de la période dans `src/server/domain/period.ts` | Point unique de vérité, réutilisable par la clôture, la création de compte et les UI. | Répliquer le calcul dans chaque service – risque d’incohérence. |
| Utiliser la clé d’idempotence `{ organizationId, year }` pour le job de clôture | Garantit qu’un même exercice ne crée qu’un seul `CARRYOVER`/`EXPIRATION`. | Aucun idempotence – risque de doublons en cas de relance. |
| Auditer les changements via `AuditEvent` `action: "period.update"` | Conformité aux exigences d’audit, traçabilité complète. | Aucun audit – perte d’historique. |
| ACL : créer la permission `leaveperiod.manage` (profil `ADMIN` et `SUPER_ADMIN`) | Sépare clairement la gestion des périodes des autres droits ACL. | Réutiliser `organization.manage` – confusion de responsabilités. |

## 5. Modèle de données (changements Prisma)

```prisma
model Organization {
  // champs existants …
  settings Json @default("{}")
  // aucun changement de type, la clé leavePeriod sera stockée dans le JSON
}

model LeavePolicy {
  // champs existants …
  carryoverLimit Decimal? // déjà présent
  validFrom      Date?    // nouvelle, date ISO de début de validité
  validTo        Date?    // nouvelle, date ISO de fin de validité (null = illimitée)
}
```

*Pas de nouvelle table.*  
Le JSON `settings` pourra contenir :

```json
{
  "leavePeriod": {
    "startMonth": 6,
    "startDay": 1
  }
}
```

## 6. Règles métier détaillées

1. **Calcul de la période courante**  
   - Lire `Organization.settings.leavePeriod`. Si absent, valeur par défaut `{ startMonth: 1, startDay: 1 }`.  
   - À partir d’une date de référence `refDate` (ex. `today` ou `effectiveDate` d’une transaction) :  
     - Déterminer l’année de début `Y` :  
       - Si `refDate` ≥ `${Y}-${startMonth}-${startDay}` alors `periodStart = ${Y}-${startMonth}-${startDay}`.  
       - Sinon `periodStart = ${Y-1}-${startMonth}-${startDay}`.  
     - `periodEnd` = `periodStart` + 1 année - 1 jour.  
   - Retourner `{ periodStart: ISO, periodEnd: ISO }`.

2. **Création d’un `LeaveBalanceAccount`**  
   - Utiliser le `periodStart` calculé au moment de la création (soumission de première demande ou import).  
   - Vérifier l’existence d’un compte identique (`userId`, `leaveTypeId`, `periodStart`) : si présent, réutiliser (idempotence).  

3. **Versionnement de `LeavePolicy`**  
   - Lors de la lecture d’une règle, sélectionner la version dont `validFrom ≤ date ≤ validTo` (ou `validTo` null).  
   - Si aucune version ne correspond, lever `PolicyNotFoundError`.  

4. **Clôture annuelle** (`closeout.ts`)  
   - Pour chaque organisation, récupérer la configuration de période.  
   - Calculer la période de l’année à clôturer (`periodStart` de l’exercice N).  
   - Appliquer les règles de `carryoverLimit` en fonction de la version de `LeavePolicy` valide à la date de clôture.  

5. **Migration des comptes existants**  
   - Au premier lancement après le déploiement, exécuter un script de migration qui :  
     - Identifie les comptes avec `periodStart` = `${year}-01-01`.  
     - Recalcule le `periodStart` selon la nouvelle configuration.  
     - Si le nouveau `periodStart` diffère, crée un nouveau compte avec la même balance (transaction `ADJUSTMENT`) et marque l’ancien comme `obsolete` (status logique, pas de suppression).  
   - Le script est idempotent grâce à la contrainte `@@unique([userId, leaveTypeId, periodStart])`.  

## 7. Interface utilisateur

- **Page admin** `src/app/(app)/admin/periode-cp/page.tsx`  
  - Formulaire avec deux sélecteurs : *Mois de début* (1‑12) et *Jour de début* (1‑31).  
  - Affichage de la période actuelle (`periodStart` / `periodEnd`) et de la prochaine clôture prévue.  
  - Bouton **Enregistrer** déclenche l’API `POST /api/admin/leave-period`.  
  - Historique des changements (requête `GET /api/admin/leave-period/history`).  

- **Feedback** : toast de succès, affichage d’erreurs de validation (ex. jour invalide pour le mois).  

## 8. API / Server actions

| Méthode | Route | Description | ACL |
|---------|-------|-------------|-----|
| `GET` | `/api/admin/leave-period` | Retourne la configuration actuelle (`startMonth`, `startDay`). | `leaveperiod.manage` |
| `POST` | `/api/admin/leave-period` | Met à jour la configuration. Corps `{ startMonth: Int, startDay: Int }`. | `leaveperiod.manage` |
| `GET` | `/api/admin/leave-period/history` | Historique des `AuditEvent` `period.update`. | `leaveperiod.manage` |

*Implémentation* : utilise `prisma.organization.update` avec `jsonSet` (via `$jsonSet` ou manipulation côté TS).  

## 9. Job / batch / cron (si applicable)

- **Job de clôture annuelle** (`scripts/close-year.ts`)  
  - Paramètre `--year` (exercice à clôturer).  
  - Idempotence : clé `closeout:${organizationId}:${year}` stockée dans `Notification` (`sourceKey`).  
  - Avant exécution, vérifie l’existence d’un `CARRYOVER` du même exercice : si présent, skip.  

- **Job de migration** (`scripts/migrate-leave-period.ts`)  
  - Exécuté une fois post‑déploiement.  
  - Idempotence via la même contrainte unique sur `LeaveBalanceAccount`.  

## 10. Sécurité et ACL

- Permission `leaveperiod.manage` définie dans `src/server/acl/permissions.ts`.  
- Seuls les rôles `ADMIN` et `SUPER_ADMIN` possèdent cette permission (via `profiles.ts`).  
- Toutes les actions passent par le moteur ACL (`src/server/acl/engine.ts`).  
- Aucun champ `passwordHash` n’est exposé dans les payloads.  

## 11. Idempotence et reprise sur échec

- **Mise à jour de la configuration** : clé d’idempotence `organizationId` (unique). Si la même configuration est envoyée deux fois, la seconde mise à jour détecte l’absence de changement et ne crée pas d’`AuditEvent`.  
- **Job de clôture** : clé `closeout:${organizationId}:${year}`. En cas d’échec, le job peut être relancé sans créer de doublons.  
- **Migration** : la contrainte unique sur `LeaveBalanceAccount` empêche la création de comptes dupliqués.  

## 12. Tests

| Niveau | Scope | Exemple de scénario |
|--------|-------|----------------------|
| Unit (`vitest`) | `src/server/domain/period.ts` | Vérifier le calcul de `periodStart`/`periodEnd` pour différentes configurations et dates de référence. |
| Unit | `src/server/services/closeout.ts` | Simuler une clôture avec deux versions de `LeavePolicy` et s’assurer que le bon `carryoverLimit` est appliqué. |
| E2E (`playwright`) | UI admin | Modifier la période, vérifier que l’API renvoie la nouvelle configuration et qu’un `AuditEvent` est créé. |
| E2E | Job de clôture | Exécuter le script `close-year.ts` deux fois et confirmer l’absence de double `CARRYOVER`. |
| Benchmark (`scripts/benchmark.ts`) | Performance du calcul de période sur 10 000 comptes | S’assurer que le temps moyen reste < 50 ms. |

Tous les tests utilisent la base de données de test (`tempo_test`) et ne touchent jamais `tempo_prod` ni les variables `env.prod`.

## 13. Migration de données

1. **Script de migration** (`prisma/migrations/20260728_add_leavepolicy_validity.sql`) :

```sql
ALTER TABLE "LeavePolicy"
  ADD COLUMN "validFrom" DATE,
  ADD COLUMN "validTo"   DATE;
```

2. **Back‑fill** :  
   - Pour chaque `LeavePolicy` existante, définir `validFrom = '1970-01-01'` et `validTo = NULL`.  
   - Aucun impact sur les règles actuelles.

3. **Migration des comptes** (`scripts/migrate-leave-period.ts`) – idempotent, décrit en §9.

## 14. Risques et mitigations

| Risque | Impact | Mitigation |
|--------|--------|------------|
| Incohérence entre comptes existants et nouvelle période | Soldes erronés | Migration douce avec création de comptes de substitution et audit complet. |
| Erreur de configuration (ex. 31/02) | Blocage du calcul | Validation stricte côté API et UI (utilisation de `Date` JS + vérification du jour réel). |
| Conflit de version de `LeavePolicy` pendant la clôture | Application d’une règle obsolète | Le job récupère la version valide à la date de clôture (`effectiveDate = periodEnd`). |
| Dépendance au JSON `settings` non typé | Bugs silencieux | Tests d’intégrité du JSON à chaque lecture/modification, schéma TypeScript strict. |

## 15. Critères d'acceptation (DoD)

- [ ] La configuration de période est stockée dans `Organization.settings.leavePeriod` et modifiable via l’API admin.  
- [ ] `src/server/domain/period.ts` expose `getCurrentPeriod(orgId: string, refDate: string): { periodStart: string, periodEnd: string }`.  
- [ ] `LeavePolicy` possède les champs `validFrom` et `validTo` et les requêtes les utilisent correctement.  
- [ ] Le job de clôture annuelle utilise la période configurée et reste idempotent.  
- [ ] Tous les changements de période génèrent un `AuditEvent` `action: "period.update"` avec `data` contenant `before` et `after`.  
- [ ] Les permissions `leaveperiod.manage` sont appliquées et testées.  
- [ ] La migration des comptes existants s’exécute sans perte de données et est ré‑exécutable sans créer de doublons.  
- [ ] Couverture de tests ≥ 80 % sur les nouveaux modules (`period.ts`, API, UI).  

## 16. Décisions ouvertes (à trancher avec David)

1. **Périmètre de la configuration** – doit‑elle être uniquement au niveau `Organization` ou autoriser un override par `Site` (ex. sites multi‑région avec conventions différentes) ?  
2. **Gestion du jour de fin** – garder le calcul « +1 année - 1 jour » ou permettre une configuration explicite `endMonth`/`endDay` ?  
3. **Versionnage de `LeavePolicy`** – ajouter une table `LeavePolicyVersion` pour plus de flexibilité ou rester sur les deux champs `validFrom`/`validTo` ?  
4. **Stratégie de migration des soldes** – créer automatiquement un compte de substitution ou demander une validation manuelle par l’administrateur.  
5. **Nom de la permission** – `leaveperiod.manage` vs `organization.leavePeriod.manage` – impact sur la lisibilité du fichier `permissions.ts`.  
