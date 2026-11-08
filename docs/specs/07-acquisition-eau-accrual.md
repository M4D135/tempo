# 07 — acquisition-eau-accrual

**Statut** : Livré (2026-07-28)
**Priorité** : P2  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Les soldes de congés sont actuellement alimentés uniquement par des écritures manuelles. Aucun mécanisme automatisé n’applique le droit à congé mensuel prévu par la politique de congés. L’absence de ce job entraîne des incohérences entre les droits théoriques et les soldes réels, surtout pour les nouveaux arrivants ou les départs en cours de mois.

## 2. Objectifs (et non-objectifs)
- Implémenter un job mensuel qui crée des `LeaveBalanceTransaction` de type `ACCRUAL` pour chaque compte actif.  
- Appliquer le prorata d’arrivée/départ selon le `WorkSchedule` de l’utilisateur.  
- Respecter les plafonds annuels éventuels.  
- Garantir l’idempotence et l’audit complet du batch.  
- Ne pas modifier les processus de clôture annuelle (spec 01) ni les règles d’off‑boarding (spec 02) au-delà de la désactivation des comptes.  
- Non‑objectif : modification de la logique de calcul de la couverture (spec 04).

## 3. État actuel du code
- `BalanceTransactionType.ACCRUAL` présent dans l’énumération.  
- `src/server/domain/balance.ts` décrit les signes des quantités, `ACCRUAL` positif.  
- Aucun job ou script d’acquisition mensuelle.  
- UI admin affiche le libellé « Acquisition » mais ne crée aucune transaction.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Introduire le champ `LeavePolicy.monthlyAccrual Decimal?` | Permet de paramétrer le quota mensuel au niveau de la politique, source unique de vérité. | Stocker le quota dans un tableau de configuration externe (JSON) – moins typé, plus difficile à auditer. |
| Introduire le champ `LeaveType.annualCap Decimal?` | Gestion du plafond annuel directement liée au type de congé, facilite la validation lors de l’accrual. | Gérer le plafond dans `LeavePolicy` – complexité supplémentaire lorsqu’un type possède plusieurs politiques. |
| Créer le modèle `AccrualRun` avec `id`, `organizationId`, `year`, `month`, `executedAt`, `sourceKey` unique (`@@unique([organizationId, year, month])`) | Fournit une clé d’idempotence naturelle et trace l’historique des exécutions. | Utiliser uniquement `AuditEvent` comme idempotence – difficile à requêter pour le contrôle de doublons. |
| Utiliser l’arrondi « bancaire » (`ROUND_HALF_EVEN`) sur les quantités calculées | Conformité aux pratiques comptables et minimise les biais d’arrondi cumulatifs. | Arrondi commercial (`ROUND_HALF_UP`) – crée un léger surplus sur le long terme. |
| Scheduler systemd timer (`tempo-accrual.timer`) déclenché le 1ᵉʳ jour du mois à 02:00 | Intégration native à l’infrastructure actuelle, fiable et observable via `systemctl`. | Cron Docker – nécessite un conteneur supplémentaire, moins transparent. |

## 5. Modèle de données (changements Prisma)
```prisma
model LeavePolicy {
  // champs existants …
  monthlyAccrual Decimal? @db.Decimal(8,2) // quota mensuel en jours ou heures selon LeaveType.unit
}

model LeaveType {
  // champs existants …
  annualCap Decimal? @db.Decimal(8,2) // plafond annuel, null = illimité
}

model AccrualRun {
  id            Int      @id @default(autoincrement())
  organizationId Int
  year          Int
  month         Int
  executedAt    DateTime @default(now())
  sourceKey     String   @unique
  @@unique([organizationId, year, month])
}
```
Aucun autre modèle n’est modifié.

## 6. Règles métier détaillées
1. **Sélection des comptes**  
   - Parcourir tous les `LeaveBalanceAccount` dont le `user.status = ACTIVE`.  
   - Ignorer les comptes dont le `LeavePolicy` n’a pas de `monthlyAccrual` défini.  

2. **Calcul du facteur de prorata**  
   - Déterminer le premier et le dernier jour ouvré du mois à partir du `WorkSchedule` de l’utilisateur.  
   - Si `User.startDate` (date d’entrée) ou `User.deactivatedAt` (date de sortie) intersecte le mois, calculer le nombre de jours ouvrés effectifs (`effectiveDays`).  
   - Facteur = `effectiveDays / totalWorkingDaysInMonth`.  

3. **Montant de l’accrual**  
   - `base = LeavePolicy.monthlyAccrual` (positif).  
   - `accrualQuantity = base * factor`.  
   - Appliquer l’arrondi bancaire à deux décimales.  

4. **Application du plafond annuel**  
   - Si `LeaveType.annualCap` non null, récupérer le solde cumulé (`SUM(quantity)` des transactions de type `ALLOCATION`, `ACCRUAL`, `CARRYOVER`, `MIGRATION`, `RESTITUTION` depuis le 1ᵉʳ jour de l’année).  
   - Si `currentYearTotal + accrualQuantity > annualCap`, réduire `accrualQuantity` à `annualCap - currentYearTotal` (minimum 0).  

5. **Création de la transaction**  
   - Insérer un `LeaveBalanceTransaction` avec :  
     - `type = ACCRUAL`  
     - `quantity = accrualQuantity` (positif)  
     - `effectiveDate = first day of month (YYYY-MM-01)`  
     - `reason = 'Acquisition mensuelle'`  
     - `requestId = null`  
     - `createdById = system user id (ex: 0)`  

6. **Idempotence**  
   - Avant insertion, vérifier l’existence d’un `AccrualRun` avec `year`/`month`/`organizationId`.  
   - Si présent, ne rien faire (batch déjà exécuté).  
   - Sinon créer l’`AccrualRun` puis les transactions.  

7. **Audit**  
   - `AuditEvent` :  
     - `action = 'accrual.batch'`  
     - `subjectType = 'AccrualRun'`  
     - `subjectId = AccrualRun.id`  
     - `actorId = system user id`  
     - `data = { year, month, processedAccounts: N, totalQuantity: Decimal }`  
   - Optionnel (configurable) : un `AuditEvent` par compte (`action = 'accrual.account'`).  

## 7. Interface utilisateur
- **Admin → Soldes** : ajouter une colonne « Dernier accrual » affichant la date du dernier `ACCRUAL` pour chaque compte.  
- **Admin → Politique de congés** : champ `monthlyAccrual` (input décimal) et `annualCap` (input décimal) avec validation >0.  
- Aucun nouveau flux côté employé.

## 8. API / Server actions
| Endpoint | Méthode | Description | ACL |
|----------|--------|-------------|-----|
| `/api/admin/accrual/run` | POST | Lance le job d’accrual pour le mois en cours (ou spécifié via payload). Retourne l’id du `AccrualRun`. | `Permission.ACCRUAL_RUN` (profil ADMIN) |
| `/api/admin/accrual/preview` | POST | Retourne le calcul prévisionnel sans persistance (dry‑run). | `Permission.ACCRUAL_PREVIEW` (profil ADMIN) |

Payload du run : `{ year: Int, month: Int }` (facultatif, défaut = mois courant).  

## 9. Job / batch / cron (si applicable)
- **Script** : `scripts/run-accrual.ts [year] [month]`  
  - Charge le `prisma` client, exécute `accrualService.run(year, month, actorId = 0)`.  
  - Retourne le `sourceKey` (`accrual-{orgId}-{year}-{month}`) et le résumé.  
- **Systemd timer** : `tempo-accrual.timer` déclenché le 1ᵉʳ du mois à 02:00, dépend de `tempo.service`.  
- **Idempotence** : le service vérifie `AccrualRun` avant toute création.  

## 10. Sécurité et ACL
- Vérification via `src/server/acl/engine.ts` : seul le rôle `ADMIN` (ou profil système adéquat) possède `Permission.ACCRUAL_RUN` et `Permission.ACCRUAL_PREVIEW`.  
- Aucun champ `passwordHash` n’est utilisé dans le batch.  
- Le `system user` (id = 0) possède les droits nécessaires et est exclu des contrôles de visibilité.  

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `AccrualRun.sourceKey = 'accrual-{orgId}-{year}-{month}'`.  
- En cas d’échec intermédiaire, le script peut être relancé ; la présence de l’`AccrualRun` empêche la duplication.  
- Les transactions sont créées dans une même transaction Prisma (`tx`) afin d’assurer l’atomicité.  

## 12. Tests
- **Unitaires** (`tests/unit/accrual.service.test.ts`) :  
  - Calcul du facteur de prorata (cas arrivée, départ, plein mois).  
  - Application du plafond annuel.  
  - Arrondi bancaire.  
  - Idempotence (re‑exécution ne crée pas de nouvelles transactions).  
- **E2E** (`tests/e2e/accrual.e2e.test.ts`) :  
  - Exécution du script via API `/api/admin/accrual/run` et vérification du solde.  
  - Vérification du `AuditEvent` généré.  
- **Benchmark** (`scripts/benchmark.ts`) : mesurer le temps d’exécution sur 24 utilisateurs.  
- Aucun test n’accède à `tempo_prod` ni ne charge `env.prod`.  

## 13. Migration de données
```bash
# 1. Générer la migration Prisma
pnpm prisma migrate dev --name add_accrual_fields

# 2. Backfill des champs existants
prisma db execute <<SQL
UPDATE "LeavePolicy" SET "monthlyAccrual" = 0 WHERE "monthlyAccrual" IS NULL;
UPDATE "LeaveType" SET "annualCap" = NULL WHERE "annualCap" IS NULL;
SQL
```
- Aucun changement de données historiques requis.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Double comptabilisation si `AccrualRun` n’est pas créé avant les transactions. | Solde gonflé. | Créer `AccrualRun` en première opération de la transaction. |
| Erreur de calcul du prorata pour des horaires complexes. | Sous‑ou sur‑allocation. | Couvrir tous les cas de `WorkScheduleDay` dans les tests unitaires. |
| Défaillance du timer systemd. | Pas d’acquisition mensuelle. | Ajouter une alerte `systemd` et un endpoint de relance manuel. |
| Plafond annuel mal configuré (null vs 0). | Acquisition bloquée ou illimitée. | Validation stricte dans l’UI et dans le service (`annualCap >= 0`). |

## 15. Critères d'acceptation (DoD)
- Le job mensuel crée une transaction `ACCRUAL` pour chaque compte actif, avec le bon montant et le bon `effectiveDate`.  
- Le prorata est correctement appliqué pour les arrivées et départs.  
- Le plafond annuel est respecté lorsqu’il est défini.  
- Aucun doublon n’apparaît après relance du job (idempotence vérifiée).  
- Un `AuditEvent` `accrual.batch` est enregistré avec les métadonnées attendues.  
- L’UI admin affiche la date du dernier accrual et les nouveaux champs de politique.  
- Tous les tests unitaires et e2e passent sur la base de développement locale.

## 16. Décisions ouvertes (à trancher avec David)
- Choix définitif de l’arrondi : bancaire (`ROUND_HALF_EVEN`) vs commercial (`ROUND_HALF_UP`).  
- Position du `system user` (id = 0) : créer un enregistrement dédié ou réutiliser un compte existant.  
- Gestion du cas où `monthlyAccrual` est `null` : le considérer comme 0 ou lever une erreur de configuration.  
- Niveau de granularité du `AuditEvent` par compte : toujours générer ou optionnel via paramètre de configuration.  
