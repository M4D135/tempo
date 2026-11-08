# 01 — clôture-annuelle

**Statut** : Verrouillé  
**Priorité** : P0  
**Dernière mise à jour** : 2026-07-28  

## 1. Contexte et motivation
La clôture annuelle des soldes de congés doit être fiable, traçable et automatisée.  
Actuellement la procédure ne s’exécute que via le script CLI `scripts/close-year.ts`, ne supporte qu’une période calendaire fixe (01/01 → 31/12), ne propose aucun aperçu préalable, n’envoie aucune notification et ne verrouille pas les périodes déjà clôturées. Le manque de planification (cron) et d’audit granulaire expose l’organisation à des incohérences de solde et à des pertes de données.

## 2. Objectifs (et non-objectifs)

**Objectifs**  
- Automatiser la clôture annuelle pour chaque organisation.  
- Permettre la configuration d’une période de clôture (ex. 01/06 → 31/05).  
- Offrir un aperçu « dry‑run » consultable avant l’exécution réelle.  
- Garantir l’idempotence par organisation + année.  
- Enregistrer un audit détaillé (un `AuditEvent` par compte traité).  
- Notifier les collaborateurs et leurs managers du report/expiration.  
- Verrouiller la période clôturée afin d’interdire toute écriture ultérieure.  

**Non‑objectifs**  
- Gestion de politiques de report différenciées par collaborateur (hors du scope).  
- Modification du calcul de `LeavePolicy.carryoverLimit` (déjà existant).  
- Migration des soldes historiques antérieurs à 2020.

## 3. État actuel du code
- `src/server/services/closeout.ts` implémente `closeYear(organizationId, year, actorId)` avec idempotence basée sur l’existence d’un `CARRYOVER` sur le compte N+1.  
- `src/server/domain/closeout.ts` fournit `computeCloseout({ balance, carryoverLimit })`.  
- `scripts/close-year.ts` exécute le service en CLI, ne gère qu’une seule organisation et ne propose aucun dry‑run.  
- `BalanceTransactionType` comprend déjà `CARRYOVER` et `EXPIRATION`.  
- `LeavePolicy.carryoverLimit` est présent.  
- `Organization.settings` est un champ JSON extensible.  
- Aucun déclencheur planifié, aucune UI d’aperçu, aucune notification, aucun verrou de période, aucun audit granulaire.

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Introduire un modèle `CloseoutRun` pour stocker l’état d’une clôture (idempotence, reprise). | Permet de marquer globalement la clôture d’une année et de relancer sans duplication. | Utiliser uniquement la présence du `CARRYOVER` comme clé d’idempotence – ne permet pas de suivre l’état global. |
| Ajouter la clé `closeoutPeriod` dans `Organization.settings` (`{ startMonth: Int, startDay: Int }`). | Réutilise le champ JSON existant, évite une migration de colonne. | Créer de nouvelles colonnes `closeoutStartMonth/Day` – migration plus lourde. |
| Implémenter un endpoint API `GET /admin/closeout/preview?year=` et `POST /admin/closeout/run`. | Sépare clairement l’étape de visualisation du déclenchement réel. | Fusionner les deux actions dans un seul endpoint – rend le dry‑run difficile à exploiter côté UI. |
| Verrouiller la période clôturée via un champ `lockedUntil` ajouté à `LeaveBalanceAccount`. | Empêche toute écriture post‑clôture tout en restant compatible avec le modèle existant. | Utiliser uniquement des triggers PostgreSQL – complexité hors du scope du code TypeScript. |
| Utiliser le service de notification `notify()` avec `sourceKey = 'closeout:{orgId}:{year}'`. | Garantit l’idempotence de la notification grâce à la contrainte unique sur `Notification`. | Créer un nouveau service de messagerie – duplication inutile. |
| Planifier la clôture via un timer systemd (`tempo-closeout.timer`) qui invoque `scripts/close-year.ts --dry-run && scripts/close-year.ts`. | S’appuie sur l’infrastructure existante de timers, facilite le monitoring. | Implémenter un cron interne à l’application – nécessite un worker supplémentaire. |

## 5. Modèle de données (changements Prisma)

```prisma
model CloseoutRun {
  id            String   @id @default(uuid())
  organizationId String
  year          Int
  status        String   // 'PENDING' | 'COMPLETED' | 'FAILED'
  startedAt     DateTime @default(now())
  completedAt   DateTime?
  actorId       String
  idempotenceKey String @unique // `${organizationId}:${year}`
  @@index([organizationId, year])
}

model LeaveBalanceAccount {
  // champs existants …
  lockedUntil   DateTime? // null = non verrouillée, sinon date de fin de verrou
}
```

- Aucun autre champ n’est ajouté.  
- `Organization.settings` reste un `Json` ; la clé `closeoutPeriod` sera stockée sous forme `{ "closeoutPeriod": { "startMonth": 6, "startDay": 1 } }`.

## 6. Règles métier détaillées

1. **Détermination de la période de clôture**  
   - Si `Organization.settings.closeoutPeriod` existe, la période s’étend du `startMonth/startDay` de l’année `year` au jour précédent la même date de l’année `year+1`.  
   - Sinon, période calendaire du `01-01-${year}` au `31-12-${year}`.

2. **Dry‑run (preview)**  
   - Récupère tous les `LeaveBalanceAccount` dont `periodStart` correspond à la période calculée.  
   - Pour chaque compte, applique `computeCloseout` et produit un tableau `{ userId, leaveTypeId, balance, carried, expired }`.  
   - Aucun `LeaveBalanceTransaction` n’est créé, aucune modification de `lockedUntil`.  
   - Retourne le tableau et le total des comptes, reportés et expirés.

3. **Exécution réelle**  
   - Crée (ou récupère) un `CloseoutRun` avec `idempotenceKey = '${orgId}:${year}'`. Si déjà `status = COMPLETED`, le job est ignoré (idempotence).  
   - Ouvre une transaction globale (`db.$transaction`) qui parcourt les comptes.  
   - Pour chaque compte :  
     a. Vérifie `lockedUntil` < now (sinon abort).  
     b. Crée une transaction `EXPIRATION` (quantity = -expired).  
     c. Crée ou met à jour le compte de l’année suivante (`ensureAccount`) puis crée une transaction `CARRYOVER` (quantity = carried).  
     d. Met à jour `lockedUntil` du compte N à `periodEnd` (date du dernier jour de la période).  
     e. Enregistre un `AuditEvent` :  
        ```json
        {
          "action": "balance.closeout",
          "subjectType": "LeaveBalanceAccount",
          "subjectId": "<accountId>",
          "actorId": "<actorId>",
          "data": { "year": year, "carried": carried, "expired": expired }
        }
        ```
   - Après le traitement de tous les comptes, met à jour `CloseoutRun.status = 'COMPLETED'` et `completedAt`.  
   - Envoie une notification aux utilisateurs concernés (`notify` avec `sourceKey = 'closeout:${orgId}:${year}'`).  

4. **Gestion des erreurs**  
   - En cas d’erreur dans la transaction globale, la transaction est rollbackée, `CloseoutRun.status = 'FAILED'` et l’erreur est remontée.  
   - Le job peut être relancé ; la présence du `CloseoutRun` avec `status = 'FAILED'` déclenche un nouveau traitement sans duplication grâce à la clé d’idempotence.

5. **Verrouillage de période**  
   - Tout `LeaveBalanceTransaction` ou import qui cible une période où `LeaveBalanceAccount.lockedUntil` ≥ now est rejeté avec `RuleMode.BLOCK` et génère un `LeaveRequestEvent` de type `PERIOD_LOCKED`.

## 7. Interface utilisateur
- **Page admin** `src/app/(app)/admin/cloture/page.tsx`  
  - Sélecteur d’année (dropdown).  
  - Bouton « Aperçu » → appel GET `/admin/closeout/preview?year=` ; affichage tableau détaillé avec totaux.  
  - Bouton « Lancer la clôture » (confirmation modal) → appel POST `/admin/closeout/run`.  
  - Indicateur de statut (`PENDING`, `COMPLETED`, `FAILED`) récupéré depuis `CloseoutRun`.  
  - Historique des clôtures précédentes (liste des `CloseoutRun`).  

- **Notifications**  
  - Message dans le tableau de bord de chaque collaborateur indiquant le report/expiration du solde de l’année clôturée.  
  - Email (via `notify`) envoyé aux managers contenant le récapitulatif de leurs équipes.

## 8. API / Server actions
| Méthode | Route | Description | Permissions |
|--------|-------|-------------|-------------|
| GET | `/api/admin/closeout/preview?year=` | Retourne le dry‑run détaillé. | `balance.closeout.preview` |
| POST | `/api/admin/closeout/run` | Lance la clôture réelle (body `{ year: number }`). | `balance.closeout.run` |
| GET | `/api/admin/closeout/runs` | Liste les `CloseoutRun` (filtrable par année). | `balance.closeout.view` |

Implémentation dans `src/server/controllers/closeout.ts` avec validation du payload, appel au service `closeoutService.runYear`.

## 9. Job / batch / cron (si applicable)
- **systemd timer** `tempo-closeout.timer` (exécution chaque 1er janvier à 02:00)  
  ```ini
  [Unit]
  Description=Clôture annuelle des soldes Tempo

  [Timer]
  OnCalendar=*-01-01 02:00:00
  Persistent=true

  [Install]
  WantedBy=timers.target
  ```
- Le service `tempo-closeout.service` exécute `npx tsx scripts/close-year.ts --dry-run && npx tsx scripts/close-year.ts`.  
- Retour de code 0 → succès, sinon log dans `/var/log/tempo/closeout.log`.  
- Le script utilise le nouveau logique de preview puis d’exécution réelle.

## 10. Sécurité et ACL
- Permission `balance.closeout.preview` : accordée aux rôles `ADMIN` et `AUDITOR`.  
- Permission `balance.closeout.run` : uniquement aux rôles `ADMIN` et aux super‑admins (`User.isSuperAdmin = true`).  
- Le moteur ACL (`src/server/acl/engine.ts`) valide le `actorId` contre ces permissions avant toute exécution.  
- Aucun champ `passwordHash` n’est exposé dans les actions.  
- Les notifications respectent les préférences `User.notifyDecisions` et `User.notifyApprovals`.

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `${organizationId}:${year}` stockée dans `CloseoutRun.idempotenceKey` (unique).  
- Si un `CloseoutRun` avec `status = 'COMPLETED'` existe, le job se termine immédiatement (no‑op).  
- En cas d’échec, le même `CloseoutRun` reste en `FAILED`; une relance réexécute la transaction complète.  
- Les `Notification` sont idempotentes grâce à `sourceKey = 'closeout:${orgId}:${year}'`.  
- Les `AuditEvent` sont créés par compte, donc aucun doublon même en relance.

## 12. Tests
- **Unitaires** (`tests/unit/closeout.service.test.ts`)  
  - `computeCloseout` avec différents `carryoverLimit`.  
  - `previewCloseout` renvoie les bons totaux.  
  - Vérification de la création de `CloseoutRun` et de la contrainte d’unicité.  

- **E2E** (`tests/e2e/closeout.e2e.spec.ts`)  
  - Parcours complet : admin ouvre la page, lance l’aperçu, confirme la clôture, vérifie les notifications et les `AuditEvent`.  
  - Scénario d’échec simulé (transaction volontairement rejetée) et relance.  

- **Benchmark** (`scripts/benchmark.ts`)  
  - Mesure du temps de traitement pour 1000 comptes sur une organisation factice.  

- Tous les tests utilisent la base de données `tempo_test` (pas `tempo_prod`) et ne chargent jamais `env.prod`.

## 13. Migration de données
```bash
# 1. Générer le nouveau schéma Prisma
pnpm prisma migrate dev --name add_closeout_run_and_lock

# 2. Backfill des champs `lockedUntil` à NULL (déjà par défaut) – aucune donnée existante à modifier.

# 3. Aucun script de migration supplémentaire requis.
```

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Oubli de mise à jour du `lockedUntil` sur les comptes existants. | Transactions post‑clôture possibles. | Vérifier dans le job que chaque compte traité reçoit bien `lockedUntil = periodEnd`. |
| Défaillance du timer systemd (non‑démarré). | Clôture non exécutée. | Ajouter une alerte de santé dans le dashboard et un script de vérification quotidien. |
| Conflit de clé d’idempotence en multi‑organe (clé non unique). | Double clôture. | `CloseoutRun.idempotenceKey` est unique au niveau DB, la création échoue si doublon. |
| Notification non reçue (préférence désactivée). | Mécontentement des utilisateurs. | Le service `notify` vérifie `notifyDecisions`; si désactivé, envoie un email système (fallback). |
| Modification du `Organization.settings` par un tiers non‑autorisé. | Période de clôture erronée. | ACL `organization.settings.update` réservée aux `ADMIN`. |

## 15. Critères d'acceptation (DoD)
- ✅ Le job planifié s’exécute chaque 1er janvier et crée un `CloseoutRun` avec statut `COMPLETED`.  
- ✅ La page admin affiche correctement l’aperçu et le bouton de lancement.  
- ✅ La clôture réelle crée les transactions `EXPIRATION` et `CARRYOVER` avec les quantités attendues.  
- ✅ Un `AuditEvent` est enregistré pour chaque compte traité.  
- ✅ Les utilisateurs et leurs managers reçoivent une notification contenant le récapitulatif.  
- ✅ Aucun `LeaveBalanceTransaction` n’est créé lorsqu’on exécute uniquement le dry‑run.  
- ✅ La période clôturée est verrouillée (`lockedUntil` = fin de période).  
- ✅ Relancer la clôture pour la même année n’entraîne aucune duplication.  
- ✅ Tous les tests unitaires et e2e passent sur la base `tempo_test`.  

## 16. Décisions ouvertes (à trancher avec David)

> **Verrouillé le 2026-07-28 — décisions tranchées par David :**

1. **Format de `CloseoutRun.status`** → **enum typé `CloseoutStatus`** (PENDING/COMPLETED/FAILED). Migration légère acceptée.
2. **Gestion des périodes de clôture multiples** → **une seule période CP par organisation** (clé `Organization.settings.leavePeriod`). Pas de multi-périodes fiscales au MVP.
3. **Mode de notification** → reporté (hors MVP). La notification interne via `notify()` suffit ; pas d'email/Slack.
4. **Granularité du verrouillage** → **compte seul** (`LeaveBalanceAccount.locked`), pas les `LeaveRequest` associés.
5. **Stratégie de fallback en cas de `notify` désactivé** → **log système + `AuditEvent` uniquement**, pas d'email administratif.
