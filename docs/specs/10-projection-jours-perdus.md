# 10 — projection-jours-perdus

**Statut** : Livré (2026-07-28)
**Priorité** : P3  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Les salariés accumulent des droits à congés chaque année. Le solde réel ne reflète pas les demandes en cours ni les acquisitions futures, ce qui peut entraîner la perte de jours à la clôture annuelle. Une projection du solde en fin de période CP permet :
- d’informer les collaborateurs et leurs managers du nombre de jours qui seront perdus,
- d’inciter à poser des congés avant expiration,
- de fournir aux managers une vue agrégée des risques de perte au sein de leurs équipes.

## 2. Objectifs (et non-objectifs)

**Objectifs**  
1. Calculer, de façon déterministe et sans effet de bord, le solde projeté à la fin de la période CP pour chaque utilisateur actif.  
2. Générer une alerte « jours perdus » lorsqu’un solde projeté dépasse le `LeavePolicy.carryoverLimit` (ou lorsque ce limit = 0).  
3. Identifier les utilisateurs actifs sans aucune demande `APPROVED` ou `PENDING` sur les *N* prochains mois (paramètre configurable).  
4. Exposer un tableau de bord manager agrégé par équipe, respectant les niveaux de confidentialité (`LeaveType.privacyLevel`).  
5. Proposer, en UI, un « scenario planning » permettant de simuler l’impact d’une nouvelle demande sur le solde projeté.  
6. Déclencher, via le service de notification existant, un rappel mensuel aux salariés concernés.  

**Non‑objectifs**  
- Gestion du report réel (déjà assurée par la clôture annuelle).  
- Implémentation du calcul d’`ACCRUAL` futur (dépend de la spec 07).  
- Modification du moteur de couverture (`coverage.ts`).  

## 3. État actuel du code
- Aucun service, page ou API ne réalise de projection.  
- Modèles réutilisables disponibles : `LeaveBalanceTransaction`, `LeaveBalanceAccount`, `LeavePolicy.carryoverLimit`.  
- Fonction utilitaire `summarize` existante dans `src/server/domain/balance.ts` (utilisée par la clôture).  
- Service de notification `notify` idempotent et déjà présent.  
- UI calendrier existante mais ne montre pas de projection.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Implémenter la projection en lecture seule, sans persistance. | Simplicité, pas de duplication de données, garantit la déterminisme à chaque exécution. | Créer une table `ProjectionCache` – introduirait de la complexité de synchronisation. |
| Utiliser une agrégation SQL (`GROUP BY`) sur `LeaveBalanceTransaction` et `LeaveRequest`. | Performance sur le volume actuel (≈ 1 000 transactions) et scalabilité. | Charger tous les enregistrements en mémoire puis itérer – consommation mémoire excessive. |
| Identifier la période CP via `LeavePolicy.carryoverLimit` et la date de clôture calculée (`year-12-31` ou paramètre `Organization.settings.carryoverPeriodEnd`). | Centralise la logique déjà utilisée par la clôture. | Ajouter un nouveau champ `periodEnd` dans `LeavePolicy` – redondant. |
| Utiliser le même mécanisme de notification (`notify`) avec `sourceKey = "projection:{orgId}:{userId}:{periodEnd}"`. | Idempotence déjà assurée par la contrainte unique sur `Notification`. | Créer un nouveau service de messagerie – duplication inutile. |
| Exposer l’API via une route GET `/api/organizations/:orgId/projection` avec paramètres `start` et `end`. | Conformité aux conventions REST existantes. | Utiliser une mutation GraphQL – infrastructure non présente. |

## 5. Modèle de données (changements Prisma)
N/A — pas de changement de schéma. La projection s’appuie uniquement sur les modèles existants (`LeaveBalanceTransaction`, `LeaveBalanceAccount`, `LeaveRequest`, `LeavePolicy`, `User`, `Team`, `TeamMembership`).

## 6. Règles métier détaillées

1. **Période de projection**  
   - `periodStart` = première date civile du solde courant (`LeaveBalanceAccount.periodStart`).  
   - `periodEnd` = date de clôture CP : si `Organization.settings.carryoverPeriodEnd` est défini, l’utiliser ; sinon `YYYY-12-31` de l’année du `periodStart`.  

2. **Solde de base**  
   - `baseBalance` = somme des `LeaveBalanceTransaction.quantity` où `type` ∈ {`ALLOCATION`, `ACCRUAL`, `CARRYOVER`, `ADJUSTMENT`} et `effectiveDate` ≤ `periodEnd`.  

3. **Réservations futures**  
   - Inclure toutes les `LeaveRequest` avec `status` ∈ {`APPROVED`, `PENDING`} dont `startDate` ≤ `periodEnd`.  
   - Pour chaque demande, ajouter `chargedQuantity` (déjà exprimé en `LeaveUnit` du type).  
   - Si la demande est en `PENDING` et que la politique autorise la réservation (`reserveOnSubmit = true`), la quantité est déjà comptabilisée dans `LeaveBalanceTransaction` ; sinon, la soustraire ici.  

4. **Acquisitions futures** (si spécification 07 livrée)  
   - Ajouter les `LeaveBalanceTransaction` de type `ACCRUAL` dont `effectiveDate` > `today` et ≤ `periodEnd`.  

5. **Solde projeté**  
   - `projectedBalance = baseBalance - sum(reservations) + sum(futureAccruals)`.  

6. **Jours perdus**  
   - `carryoverLimit` = `LeavePolicy.carryoverLimit` (Decimal, null = illimité, 0 = aucune conservation).  
   - Si `carryoverLimit` ≠ null et `projectedBalance > carryoverLimit` alors `lostDays = projectedBalance - carryoverLimit` sinon `lostDays = 0`.  

7. **Alerte**  
   - Si `lostDays > 0` créer un `AuditEvent` (`action: "projection.calculate"`) et déclencher `notify` pour l’utilisateur et son manager (`User.managerId`).  
   - Le message indique : « X jours seront perdus au {periodEnd} ».  

8. **Détection d’inactivité**  
   - Pour chaque `User` actif (`status = ACTIVE`), vérifier l’absence de `LeaveRequest` avec `status` ∈ {`APPROVED`, `PENDING`} dont `startDate` ∈ `[today, today + N months]`.  
   - `N` provient de `Organization.settings.inactivityProjectionMonths` (default = 3).  

9. **Respect de la confidentialité**  
   - Si un `LeaveType.privacyLevel = SENSITIVE`, le manager ne voit pas les détails de la demande, mais le calcul agrégé (`lostDays`) reste visible.  

## 7. Interface utilisateur

| Page / composant | Description | Rôles autorisés |
|------------------|-------------|-----------------|
| **/mes-conges** – encart « Jours à perdre » | Affiche `projectedBalance`, `lostDays`, date de clôture, bouton « Simuler un nouveau congé » ouvrant un modal de scenario planning. | `EMPLOYEE`, `MANAGER`, `ADMIN` |
| **/admin/projection** | Tableau de bord agrégé par équipe : colonnes `Équipe`, `Total perdu`, `Nb sans demande`. Filtrable par période. | `MANAGER`, `ADMIN` |
| **Modal scenario** | Formulaire « Je pose X jours » → recalcul instantané du solde projeté (sans persistance). | `EMPLOYEE` |
| **Notification centre** | Liste des notifications de type `projection.alert`. | Tous les utilisateurs actifs |

## 8. API / Server actions

### 8.1 Endpoint GET projection
```ts
// src/server/api/projection.ts
export async function GET(req: Request, { params }: { params: { orgId: string } }) {
  const url = new URL(req.url);
  const start = url.searchParams.get('start'); // ISO YYYY-MM-DD
  const end = url.searchParams.get('end');     // ISO YYYY-MM-DD
  const actor = await getSessionUser(req);    // SafeUser
  await authorize(actor.id, 'projection.view.self', params.orgId);

  const result = await computeProjection({
    organizationId: params.orgId,
    userId: actor.id,
    periodStart: start!,
    periodEnd: end!,
  });

  return Response.json(result);
}
```

### 8.2 Service `computeProjection`
```ts
// src/server/services/projection.ts
export interface ProjectionResult {
  userId: string;
  periodStart: string;
  periodEnd: string;
  baseBalance: string;          // Decimal as string
  projectedBalance: string;
  lostDays: string;
  hasPendingRequests: boolean;
  isInactive: boolean;
}

export async function computeProjection({
  organizationId,
  userId,
  periodStart,
  periodEnd,
}: {
  organizationId: string;
  userId: string;
  periodStart: string;
  periodEnd: string;
}): Promise<ProjectionResult> {
  return await prisma.$transaction(async (tx) => {
    // 1. Récupérer le compte courant
    const account = await tx.leaveBalanceAccount.findUniqueOrThrow({
      where: { userId_leaveTypeId_periodStart: { userId, leaveTypeId: /* CP type id */, periodStart } },
    });

    // 2. Solde de base
    const baseAgg = await tx.leaveBalanceTransaction.groupBy({
      where: {
        accountId: account.id,
        effectiveDate: { lte: periodEnd },
        type: { in: ['ALLOCATION', 'ACCRUAL', 'CARRYOVER', 'ADJUSTMENT'] },
      },
      _sum: { quantity: true },
    });
    const baseBalance = baseAgg._sum.quantity ?? 0;

    // 3. Réservations futures
    const futureRequests = await tx.leaveRequest.findMany({
      where: {
        userId,
        status: { in: ['APPROVED', 'PENDING'] },
        startDate: { lte: periodEnd },
      },
      select: { chargedQuantity: true, status: true, policy: { select: { reserveOnSubmit: true } } },
    });
    const reservationSum = futureRequests.reduce((acc, r) => acc + Number(r.chargedQuantity), 0);

    // 4. Acquisitions futures (si présentes)
    const accrualAgg = await tx.leaveBalanceTransaction.groupBy({
      where: {
        accountId: account.id,
        effectiveDate: { gt: new Date().toISOString().split('T')[0], lte: periodEnd },
        type: 'ACCRUAL',
      },
      _sum: { quantity: true },
    });
    const futureAccrual = accrualAgg._sum.quantity ?? 0;

    // 5. Calcul du solde projeté
    const projectedBalance = baseBalance - reservationSum + futureAccrual;

    // 6. Limite de report
    const policy = await tx.leavePolicy.findUniqueOrThrow({ where: { id: account.leavePolicyId } });
    const carryoverLimit = policy.carryoverLimit ?? null;
    const lostDays = carryoverLimit !== null && projectedBalance > Number(carryoverLimit)
      ? projectedBalance - Number(carryoverLimit)
      : 0;

    // 7. Détection d’inactivité
    const inactivityMonths = (await tx.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    })).settings?.inactivityProjectionMonths ?? 3;
    const inactivityCutoff = new Date();
    inactivityCutoff.setMonth(inactivityCutoff.getMonth() + inactivityMonths);
    const hasPending = futureRequests.length > 0;
    const isInactive = !hasPending && (await tx.leaveRequest.count({
      where: {
        userId,
        status: { in: ['APPROVED', 'PENDING'] },
        startDate: { gte: new Date().toISOString().split('T')[0], lte: inactivityCutoff.toISOString().split('T')[0] },
      },
    })) === 0;

    // 8. Audit
    await tx.auditEvent.create({
      data: {
        action: 'projection.calculate',
        subjectType: 'LeaveBalanceAccount',
        subjectId: account.id,
        actorId: actor.id,
        data: {
          periodStart,
          periodEnd,
          baseBalance: baseBalance.toString(),
          projectedBalance: projectedBalance.toString(),
          lostDays: lostDays.toString(),
          hasPendingRequests: hasPending,
          isInactive,
        },
      },
    });

    return {
      userId,
      periodStart,
      periodEnd,
      baseBalance: baseBalance.toString(),
      projectedBalance: projectedBalance.toString(),
      lostDays: lostDays.toString(),
      hasPendingRequests: hasPending,
      isInactive,
    };
  });
}
```

### 8.3 Notification déclenchée
```ts
if (Number(lostDays) > 0) {
  const sourceKey = `projection:${organizationId}:${userId}:${periodEnd}`;
  await notify({
    userId,
    type: 'projection.alert',
    title: 'Jours à perdre',
    body: `${lostDays} jour(s) seront perdus au ${periodEnd}.`,
    actionUrl: `/mes-conges`,
    sourceKey,
  }, prisma);
}
```

## 9. Job / batch / cron (si applicable)

- **Nom** : `monthlyProjectionJob`  
- **Fréquence** : 1er jour de chaque mois à 02:00 UTC (systemd timer).  
- **Étapes**  
  1. Parcourir toutes les `Organization` actives.  
  2. Pour chaque `User` `status = ACTIVE`, appeler `computeProjection` avec la période CP en cours.  
  3. Si `lostDays > 0`, déclencher `notify` (idempotence via `sourceKey`).  
- **Idempotence** : la clé d’idempotence est `sourceKey = "projection:${orgId}:${userId}:${periodEnd}"`. La contrainte unique sur `Notification` empêche les doublons.  
- **Gestion des erreurs** : chaque organisation est traitée dans une transaction séparée ; en cas d’échec, le job consigne un `AuditEvent` (`action: "projection.job.failed"`), continue avec les suivantes et réessaie lors du prochain run.

## 10. Sécurité et ACL
- **Permission requise** : `projection.view.self` pour l’utilisateur qui consulte son propre solde ; `projection.view.team` pour les managers affichant le tableau de bord.  
- **Vérification** : appel à `src/server/acl/engine.ts` via `authorize(actorId, permission, organizationId)`.  
- **Masquage** : si une `LeaveRequest` concerne un `LeaveType` dont `privacyLevel = SENSITIVE`, les champs détaillés ne sont jamais renvoyés aux managers ; seules les agrégations (`lostDays`) sont exposées.  
- **Aucun `passwordHash`** n’est transmis ni stocké en session.  

## 11. Idempotence et reprise sur échec
- **Projection API** : pure fonction, aucune écriture permanente hormis l’`AuditEvent`. Rejouer la même requête produit le même résultat.  
- **Job mensuel** : idempotence assurée par la clé `sourceKey` de la notification. En cas de redémarrage du job, les notifications déjà créées sont ignorées.  
- **Audit** : chaque exécution crée un `AuditEvent` distinct, permettant de tracer les tentatives et les reprises.  

## 12. Tests

| Niveau | Type | Description | Localisation |
|--------|------|-------------|--------------|
| Unit | `vitest` | `computeProjection` avec scénarios : aucun congé, congé approuvé, congé pending, dépassement de `carryoverLimit`, `privacyLevel=SENSITIVE`. | `tests/unit/projection.test.ts` |
| Integration | `vitest` | API GET `/api/organizations/:orgId/projection` – vérifie le code 200, le format JSON, les contrôles ACL. | `tests/unit/api/projection.integration.test.ts` |
| E2E | `playwright` | Parcours UI : page « Mes congés », affichage du bandeau « Jours à perdre », modal de simulation, tableau manager. | `tests/e2e/projection.spec.ts` |
| Benchmark | `scripts/benchmark.ts` | Mesure du temps de calcul sur l’ensemble des 24 utilisateurs (SQL `GROUP BY`). | `scripts/benchmark.ts` |
| Aucun test ne pointe vers `tempo_prod` ni ne charge `env.prod`. |

## 13. Migration de données
Aucune migration nécessaire car aucune modification de schéma.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Volume de transactions croissant → ralentissement du `GROUP BY`. | Performance dégradée. | Indexer `LeaveBalanceTransaction.accountId` et `effectiveDate`; prévoir pagination dans le job. |
| Confidentialité des types `SENSITIVE` exposée par inadvertance. | Violation RGPD. | Filtrer les `LeaveRequest` sensibles avant tout calcul détaillé côté manager. |
| Dépendance à `LeavePolicy.carryoverLimit` qui peut être `null`. | Calcul erroné si non géré. | Traitement explicite : `null` = illimité → `lostDays = 0`. |
| Job mensuel interrompu → notifications manquantes. | Perte d’information. | Enregistrement de l’état du job dans `AuditEvent`; re‑exécution automatique au prochain run. |

## 15. Critères d'acceptation (DoD)
- ✅ `computeProjection` renvoie les champs attendus avec précision décimale.  
- ✅ API GET renvoie 200 pour un utilisateur actif et 403 pour un accès non autorisé.  
- ✅ Notification créée une seule fois par période grâce à `sourceKey`.  
- ✅ Tableau manager affiche correctement le total des jours perdus par équipe et la liste des utilisateurs inactifs.  
- ✅ Les demandes `SENSITIVE` ne sont pas détaillées dans l’UI manager.  
- ✅ Couverture de tests unitaires ≥ 90 % et tests e2e validés sur l’environnement de développement.
- ✅ Aucun impact sur les processus existants (clôture, notifications).  

## 16. Décisions ouvertes (à trancher avec David)
1. **Période CP configurable** – garder la règle actuelle (31/12) ou introduire un paramètre `Organization.settings.carryoverPeriodEnd` ?  
2. **Inclure les `ACCRUAL` futurs** – attendre la livraison de la spec 07 ou prévoir un placeholder ?  
3. **Granularité du scénario planning** – permettre la simulation uniquement en jours (`LeaveUnit = DAYS`) ou aussi en heures (`LeaveUnit = HOURS`).  
4. **Fréquence du job** – mensuel vs hebdomadaire – impact sur charge serveur.  
5. **Visibilité du champ `lostDays`** – le montrer aux managers uniquement ou à tous les utilisateurs (auto‑service).  

---
