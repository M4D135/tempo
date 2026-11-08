# 05 — rappels-automatiques

**Statut** : Livré (2026-07-28)
**Priorité** : P1  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Les utilisateurs doivent être relancés automatiquement lorsqu’une étape d’approbation reste en attente ou lorsqu’un congé approuvé débute le lendemain. L’absence de ces relances entraîne des retards de décision et des risques d’absence non couverte. Le champ `User.notifyReminders` existe mais n’est jamais exploité.

## 2. Objectifs (et non-objectifs)
- **Objectifs**  
  - Envoyer des notifications de rappel aux approbateurs (J+2) et aux managers (J+5).  
  - Envoyer un rappel de veille de congé aux backup, au manager d’équipe et, le cas échéant, à l’équipe.  
  - Garantir l’idempotence de chaque envoi.  
  - Auditer chaque exécution du batch.  
  - Respecter la préférence `User.notifyReminders` sauf pour les rappels critiques (veille de congé).  
- **Non‑objectifs**  
  - Modification de la logique métier de validation ou de calcul de solde.  
  - Gestion de la configuration de période de congés (c’est le chantier 09).  

## 3. État actuel du code
- `src/server/services/notify.ts` expose `notify()` idempotente via `sourceKey`.  
- `User.notifyReminders: Boolean @default(true)` présent mais non utilisé.  
- Aucun job planifié ; les scripts sont exécutés manuellement.  
- Modèles concernés : `User`, `LeaveRequest`, `ApprovalStep`, `Team`, `Notification`, `AuditEvent`.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Implémenter un service `reminders.ts` invoqué quotidiennement par un timer systemd. | Simplicité d’exploitation, pas de dépendance à un broker. | Utiliser un job queue (Bull, RabbitMQ) – surcharge inutile pour le volume. |
| Utiliser `Notification.sourceKey` comme clé d’idempotence, format `reminder:{type}:{entityId}:{date}`. | Repose sur contrainte déjà existante, garantit l’unicité. | Créer une table dédiée aux logs de rappel – duplication de logique. |
| Créer un `AuditEvent` de type `reminder.batch` contenant `totalSent`, `errors`, `runAt`. | Centralise la traçabilité, réutilise le mécanisme d’audit. | Loggers séparés sans audit – perte de visibilité. |
| Respecter `User.notifyReminders` sauf pour les rappels de veille (`critical:true`). | Conformité aux attentes utilisateurs tout en assurant la sécurité. | Ignorer totalement la préférence – risque d’insatisfaction. |
| Calculer les dates J+2, J+5, J‑1 en fonction de `Organization.timezone`. | Garantir la cohérence horaire pour toutes les organisations. | Utiliser UTC uniquement – incohérence pour les équipes hors Europe/Paris. |

## 5. Modèle de données (changements Prisma)
N/A — aucune modification de schéma n’est requise. Le service s’appuie sur les modèles existants (`User.notifyReminders`, `LeaveRequest`, `ApprovalStep`, `Team`, `Notification`, `AuditEvent`).

## 6. Règles métier détaillées
1. **Rappel approbateur J+2**  
   - Sélectionner chaque `ApprovalStep` où `status = PENDING`, `actedAt IS NULL`, et la `LeaveRequest.status = PENDING`.  
   - Calculer `reminderDate = request.submittedAt + 2 days` (timezone org).  
   - Si la date du jour correspond à `reminderDate` et `User.notifyReminders = true`, appeler `notify({ userId: approverUserId, type: 'REMINDER_APPROVAL_J2', title: ..., sourceKey: 'reminder:approval:{stepId}:J2' })`.  

2. **Escalade J+5**  
   - Même critère que J+2, mais `reminderDate = request.submittedAt + 5 days`.  
   - Si la date du jour correspond, notifier l’approbateur (comme J+2) **et** le manager de l’approbateur (`Team.managerId` du `Team` dont l’approbateur est membre).  
   - `sourceKey` = `reminder:approval:{stepId}:J5`.  

3. **Rappel veille de congé (J‑1)**  
   - Sélectionner chaque `LeaveRequest` où `status = APPROVED` et `startDate = today + 1 day` (timezone org).  
   - Notifier le `backupUserId` (si non null) avec `sourceKey = 'reminder:backup:{requestId}:J1'`.  
   - Notifier le manager de l’équipe du demandeur (`Team.managerId` où `Team.id = User.primaryTeamId`).  
   - Si `LeaveRequest.leaveType.privacyLevel != PUBLIC`, ne pas notifier l’équipe entière.  
   - Ces notifications sont **critiques** et sont envoyées même si `User.notifyReminders = false`.  

4. **Filtrage par préférence**  
   - Avant chaque envoi, vérifier `User.notifyReminders`.  
   - Sauf pour le rappel J‑1, qui ignore la préférence.  

5. **Idempotence**  
   - Avant d’appeler `notify()`, vérifier l’existence d’une `Notification` avec le même `sourceKey`.  
   - Si déjà présente, passer.  

6. **Audit**  
   - Après le traitement, créer un `AuditEvent` :  
     ```ts
     {
       action: 'reminder.batch',
       subjectType: 'SYSTEM',
       actorId: null,
       data: {
         organizationId,
         runAt: nowISO,
         totalSent: N,
         totalSkipped: M,
         errors: [{ stepId?, requestId?, errorMessage? }]
       }
     }
     ```

## 7. Interface utilisateur
- Aucun changement UI requis.  
- Le tableau “Rappels envoyés” dans l’admin peut être ajouté ultérieurement (hors scope).  

## 8. API / Server actions
- **Endpoint interne** `POST /api/internal/reminders/run` (protégé par un token système) déclenche le même traitement que le script quotidien.  
  - Payload : `{ organizationId: string }`  
  - Retour : `{ sent: number, skipped: number, errors: number }`  
  - Utilisé par les tests e2e et les opérateurs pour un run manuel.  

## 9. Job / batch / cron (si applicable)
- **Script** `scripts/run-reminders.ts`  
  - Charge la configuration `prisma` et le service `reminders.runForOrganization(orgId)`.  
  - Retourne le code de sortie 0 en cas de succès, 1 sinon.  
- **Systemd service** `tempo-reminders.service`  
  - ExecStart=`/usr/bin/pnpm run ts-node scripts/run-reminders.ts`  
  - Environment=`ORG_SLUG=default` (ou itère sur toutes les organisations).  
- **Systemd timer** `tempo-reminders.timer`  
  - OnCalendar=`*-*-* 08:00:00`  
  - Timezone=`Europe/Paris` (ou `Organization.timezone` via wrapper).  

## 10. Sécurité et ACL
- Le job s’exécute en tant que compte système, aucune session utilisateur.  
- Le endpoint `/api/internal/reminders/run` vérifie le header `X-Internal-Token` contre une valeur stockée dans `process.env.INTERNAL_TOKEN`.  
- Aucun contrôle ACL supplémentaire n’est nécessaire car aucune donnée sensible n’est exposée.  

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `sourceKey` formaté comme indiqué en §6.  
- `Notification` possède `@@unique([userId, sourceKey])` ; l’insertion échoue silencieusement si déjà existante.  
- En cas d’erreur partielle, le batch continue et consigne les erreurs dans l’`AuditEvent`.  
- Le script peut être relancé sans créer de doublons grâce à la contrainte unique.  

## 12. Tests
- **Unitaires (vitest)** `tests/unit/reminders.service.test.ts`  
  - Scénarios : J+2, J+5, J‑1, respect de `notifyReminders`, idempotence.  
- **E2E (playwright)** `tests/e2e/reminders.e2e.ts`  
  - Simuler une organisation avec des demandes et vérifier la présence de notifications dans l’UI admin (ou via API).  
- **Benchmark** `scripts/benchmark.ts`  
  - Mesurer le temps de traitement d’un batch sur 1000 demandes simulées.  
- Aucun test n’utilise la base `tempo_prod` ni les variables `env.prod`.  

## 13. Migration de données
Aucune migration nécessaire.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Oubli de prise en compte du fuseau horaire | Envoi à la mauvaise date | Centraliser le calcul via `Organization.timezone` et tester avec plusieurs zones. |
| Boucle infinie si `notifyReminders` désactivé mais rappel critique ignoré | Spam ou absence de rappel critique | Codifier explicitement le flag `critical:true` pour le rappel J‑1. |
| Saturation de la table `Notification` | Croissance illimitée | Purger les notifications anciennes (> 90 jours) via un job de maintenance mensuel. |
| Échec du script système (permissions) | Aucun rappel envoyé | Configurer le service systemd avec `Restart=on-failure` et alertes via `systemd-journald`. |

## 15. Critères d'acceptation (DoD)
- Le script `run-reminders.ts` s’exécute quotidiennement sans erreur et crée les notifications attendues.  
- Les notifications J+2, J+5 et J‑1 sont présentes avec les `sourceKey` corrects.  
- Aucun doublon n’est créé lors d’un second run le même jour.  
- Les préférences `User.notifyReminders` sont respectées, sauf pour le rappel J‑1.  
- Un `AuditEvent` `reminder.batch` est enregistré à chaque exécution avec des compteurs exacts.  
- Les tests unitaires atteignent ≥ 90 % de couverture du service `reminders`.  
- Le endpoint interne `/api/internal/reminders/run` fonctionne avec le token et renvoie les bons métriques.  

## 16. Décisions ouvertes (à trancher avec David)
- **Fréquence d’escalade** : garder J+5 ou envisager un J+7 supplémentaire ?  
- **Contenu du message** : texte exact des notifications (templates) – centraliser dans `i18n` ou laisser en dur ?  
- **Gestion du multi‑team** : si l’approbateur appartient à plusieurs équipes, quel manager est notifié en J+5 ?  
- **Purge des notifications** : politique de rétention (90 jours vs 180 jours) et mise en place d’un job de nettoyage.  
- **Option de désactivation globale** : ajouter un flag `Organization.settings.disableReminders` ?  

---
