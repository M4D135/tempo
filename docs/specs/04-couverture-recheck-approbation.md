# 04 — couverture-recheck-approbation

**Statut** : Livré (2026-07-28)
**Priorité** : P1  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Lors de la soumission d’une demande, la couverture est vérifiée une première fois. Entre la soumission et la décision du manager, d’autres demandes peuvent être approuvées, ce qui modifie la disponibilité réelle des équipes et des compétences. Sans re‑vérification, une approbation peut entraîner un dépassement du seuil `Team.minimumAvailable` ou `Skill.minimumAvailable`, violant les règles de `RuleMode`. Le chantier vise à :

* Re‑vérifier la couverture au moment de l’approbation, en mode `BLOCK` ou `WARN` configurable.  
* Prendre en compte les demi‑journées (pondération 0,5).  
* Intégrer les appartenances secondaires via `TeamMembership`.  
* Appliquer le verrou optimiste et l’audit systématique.  

## 2. Objectifs (et non‑objectifs)

**Objectifs**  
- Garantir que chaque approbation respecte la couverture configurée.  
- Générer un `AuditEvent` pour chaque vérification (OK, warning, blocage).  
- Conserver l’idempotence du processus d’approbation.  
- Optimiser les requêtes pour éviter le N+1.

**Non‑objectifs**  
- Modification du calcul de la couverture à la soumission (déjà en place).  
- Gestion des notifications de dépassement hors approbation (traitée dans la spec 05).  

## 3. État actuel du code
- `simulateForUser` dans `src/server/domain/coverage.ts` invoqué uniquement à la soumission.  
- `coverage-loader.ts` ne considère que `primaryTeamId`.  
- `LeaveRequest` possède `version Int @default(1)`.  
- `ApprovalStep` possède `requestVersion`.  
- Aucun re‑check à l’approbation.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|----------------------|
| Re‑check à l’approbation en appelant `simulateForUser` avec `mode = BLOCK` (ou `WARN` selon `Team.coverageMode`). | Garantit la conformité au moment de la décision. | Ignorer le re‑check et accepter le risque de dépassement. |
| Pondération des demi‑journées à 0,5 dans le calcul de `chargedQuantity`. | Alignement avec la sémantique métier et les exigences de précision. | Compter chaque demi‑journée comme 1, sous‑estimation du risque. |
| Inclusion de toutes les `TeamMembership` actives (primary ou secondaire) dans la simulation. | Couverture correcte même pour les membres secondaires. | Limiter aux `primaryTeamId` uniquement (déjà le comportement actuel). |
| Verrou optimiste via `SELECT ... FOR UPDATE` sur les `LeaveRequest` et `ApprovalStep` concernés, exécuté dans une transaction sérialisable. | Empêche les approbations concurrentes de dépasser le seuil. | Confiance exclusive sur le champ `requestVersion` (risque de race condition). |
| Audit `coverage.check` et `coverage.warning` avec `sourceKey` = `coverage:{requestId}:{stepSequence}` pour idempotence. | Permet de rejouer le job sans doublons. | Pas d’audit, perte de traçabilité. |
| Index composite `TeamMembership(teamId, userId, startDate, endDate)` ajouté. | Réduit le N+1 lors du chargement des membres. | Aucun index, dégradation des performances. |

## 5. Modèle de données (changements Prisma)
```prisma
// src/prisma/schema.prisma
@@index([teamId, userId, startDate, endDate], name: "TeamMembership_team_user_dates")
```
*Ajout uniquement d’un index, aucune nouvelle table ou champ.*

## 6. Règles métier détaillées
1. **Déclenchement** : Lorsqu’un `ApprovalStep` passe de `PENDING` à `APPROVED` (ou `REJECTED`), le service `leave-requests.ts` invoque `simulateForUser` avec les paramètres :  
   - `userId = approverUserId` (déterminé par ACL).  
   - `start = request.startDate`, `end = request.endDate`.  
   - `excludeRequestId = request.id` (la demande en cours).  
   - `mode = Team.coverageMode` (défaut `WARN`).  

2. **Pondération** :  
   - `DayPart.FULL` → poids 1.  
   - `DayPart.MORNING` ou `DayPart.AFTERNOON` → poids 0,5.  
   - Le poids est appliqué à `LeaveRequest.chargedQuantity` avant agrégation.  

3. **Inclusion des membres** : Un `User` est considéré présent dans une équipe si :  
   - `TeamMembership.teamId = team.id` **et**  
   - (`startDate` ≤ `date` ≤ `endDate`) **ou** (`startDate` = null **et** `endDate` = null).  

4. **Agrégation par compétence** :  
   - Pour chaque `Skill` avec `minimumAvailable > 0`, on compte les utilisateurs possédant le `Skill` (via `UserSkill` – modèle existant) qui sont absents selon la simulation.  
   - Si `Skill.mode = BLOCK` et le seuil est franchi, la couverture est `blocked`.  
   - Si `Skill.mode = WARN`, on génère un `alert` de niveau `warn`.  

5. **Résultat** :  
   - Si `blocked = true` → l’approbation est annulée, `DomainError('coverage_blocked_at_approval', …)` est levé.  
   - Si `blocked = false` mais des `alerts` de niveau `warn` existent → l’approbation continue, mais un `AuditEvent` `coverage.warning` est créé et, si `User.notifyApprovals = true`, une notification est envoyée.  

6. **Verrou optimiste** :  
   - La transaction vérifie que `LeaveRequest.version` = `ApprovalStep.requestVersion`.  
   - En cas de divergence, la transaction échoue et le client reçoit `DomainError('stale_version')`.  

## 7. Interface utilisateur
- **Page décision manager** : Ajout d’un bandeau d’information affichant le résultat de la re‑check (OK / Warning / Block).  
- **Tooltip** sur le bandeau expliquant la pondération des demi‑journées et la prise en compte des équipes secondaires.  
- Aucun changement de flux si le résultat est OK.  

## 8. API / Server actions
```ts
// src/server/actions/approveLeaveRequest.ts
export async function approveLeaveRequest(
  requestId: string,
  approverId: string,
  stepSequence: number,
): Promise<void> {
  // 1. ACL check via engine.ts (permission: request.approve.team)
  // 2. Load LeaveRequest + ApprovalStep (FOR UPDATE)
  // 3. Verify optimistic lock (request.version === step.requestVersion)
  // 4. Call coverage.check(request, approverId, mode = Team.coverageMode)
  // 5. If blocked → throw DomainError('coverage_blocked_at_approval')
  // 6. Persist APPROVED status, increment request.version
  // 7. Emit AuditEvent(s) (coverage.check, coverage.warning éventuel)
  // 8. Commit transaction
}
```
- Retourne `void` ou lève `DomainError`.  
- Idempotence assurée par la clé `sourceKey = "coverage:{requestId}:{stepSequence}"` dans `AuditEvent` et `Notification`.  

## 9. Job / batch / cron (si applicable)
N/A — la logique est invoquée synchroniquement lors de l’action d’approbation.  

## 10. Sécurité et ACL
- Permission requise : `request.approve.team` (déjà définie).  
- Aucun champ sensible (`passwordHash`) n’est utilisé.  
- Le rôle (`User.role`) n’influence pas la décision ; seul le moteur ACL décide.  

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `sourceKey = "coverage:{requestId}:{stepSequence}"`.  
- `AuditEvent` et `Notification` sont créés avec `@@unique([userId, sourceKey])` (déjà présent dans le modèle `Notification`).  
- En cas d’échec de la transaction, aucune modification n’est persistée ; la même requête peut être rejouée sans créer de doublon.  

## 12. Tests
| Niveau | Description | Localisation |
|--------|-------------|---------------|
| Unit | `simulateForUser` pondération demi‑journée, multi‑team, skill aggregation | `tests/unit/coverage.test.ts` |
| Unit | Verrou optimiste : refus d’approbation si `request.version` désynchronisé | `tests/unit/approveLeaveRequest.test.ts` |
| E2E | Workflow complet : soumission → approbation → re‑check → succès ou blocage | `tests/e2e/approval-coverage.e2e.ts` |
| Benchmark | Temps de simulation sur 1000 demandes simultanées (mesure N+1) | `scripts/benchmark.ts` (section coverage) |
- Aucun test n’accède à `tempo_prod` ni ne charge `env.prod`.  

## 13. Migration de données
```bash
# 1. Générer la migration Prisma
pnpm prisma migrate dev --name add_teammembership_index

# 2. Vérifier l’application de l’index sur la base de développement
psql $DATABASE_URL -c "
CREATE INDEX IF NOT EXISTS \"TeamMembership_team_user_dates\"
ON \"TeamMembership\" (\"teamId\", \"userId\", \"startDate\", \"endDate\");
"
```
Aucun remplissage de données nécessaire.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Augmentation du temps de transaction à cause du `FOR UPDATE`. | Latence accrue lors de pics d’approbations simultanées. | Limiter la portée de la transaction aux lignes concernées, monitorer le temps moyen, envisager un verrou de rang (`SELECT ... FOR SHARE` + re‑check). |
| Incohérence entre `Team.coverageMode` et les attentes métier. | Blocage inattendu ou absence d’avertissement. | Documenter le mode par défaut (`WARN`) et fournir une UI d’administration pour le changer. |
| Oubli de la pondération demi‑journée dans des flux futurs. | Sous‑ou sur‑estimation de la couverture. | Centraliser la fonction de calcul de poids dans `src/server/domain/coverage.ts` et l’exposer comme utilitaire partagé. |

## 15. Critères d'acceptation (DoD)
- [ ] Re‑check exécuté à chaque approbation, bloquant ou avertissant selon `Team.coverageMode`.  
- [ ] Pondération 0,5 appliquée aux demi‑journées.  
- [ ] Tous les membres actifs d’une équipe (primary ou secondaire) sont pris en compte.  
- [ ] Verrou optimiste empêchant les dépassements concurrentiels.  
- [ ] `AuditEvent` `coverage.check` créé à chaque exécution, `coverage.warning` créé en cas d’avertissement.  
- [ ] Notification envoyée aux managers si `User.notifyApprovals = true` et mode `WARN`.  
- [ ] Index `TeamMembership_team_user_dates` présent et utilisé (expliqué par plan d’exécution).  
- [ ] Couverture des tests unitaires (≥90 % de lignes) et e2e validée.  
- [ ] Documentation UI mise à jour (bandeau d’information).  

## 16. Décisions ouvertes (à trancher avec David)
1. **Valeur par défaut de `Team.coverageMode`** : garder `WARN` ou passer à `BLOCK` pour toutes les équipes ?  
2. **Granularité de la pondération** : accepter uniquement 0,5 pour les demi‑journées ou prévoir un facteur configurable (ex. 0,75 pour demi‑journées partielles) ?  
3. **Gestion des compétences critiques** : doit‑on appliquer un seuil global (somme des absents) ou un seuil par `Skill.criticality` ?  
4. **Stratégie de verrouillage** : `SELECT ... FOR UPDATE` vs transaction sérialisable complète – impact sur la charge serveur.  
5. **Notification de warning** : envoyer uniquement au manager approbateur ou également aux membres de l’équipe concernée ?  
