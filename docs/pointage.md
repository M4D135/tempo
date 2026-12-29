# Badgeuse et suivi du pointage dans Tempo

## Ma badgeuse : agir maintenant

Dans **Badgeuse** (`/pointage`), choisissez votre équipe. Le panneau **Ma badgeuse** présente votre état actuel, la journée de service, la dernière action et son heure. Il concerne toujours la personne connectée.

| État | Actions disponibles |
| --- | --- |
| Hors service | Entrée |
| En service | Pause ou Sortie |
| En pause | Reprise ou Sortie |

L’heure enregistrée vient du serveur. Une sortie pendant une pause ferme la pause puis le service. Une seule session est ouverte par personne, toutes équipes confondues ; un lien permet de rejoindre celle ouverte dans une autre équipe. Les actions sont désactivées pendant l’envoi.

Attendez le reçu **« enregistrée à… »**, qui donne l’heure confirmée par le serveur et la journée de service. Si la réponse réseau reste incertaine, utilisez **« Vérifier et réessayer la même action »** : le panneau conserve la tentative d’origine. Une action déjà reçue est confirmée avec son heure initiale, sans doublon. Si l’état a changé entre-temps, relisez l’état actualisé avant un nouveau choix.

Le temps travaillé et la pause en cours sont **provisoires**. Le panneau indique son heure de lecture et propose **Actualiser**. Il relit aussi le serveur chaque minute lorsqu’il est visible, hors envoi ou réponse incertaine ; cette actualisation automatique est suspendue pendant la saisie d’une correction. L’estimation en cours s’arrête après une minute sans nouvelle lecture, puis un message invite à actualiser. Seules les actions confirmées font foi.

## Consulter une journée et son historique

**Consulter une journée** sélectionne la date à examiner. Ce choix ne change pas l’heure d’un nouveau pointage : les boutons de la Badgeuse enregistrent toujours l’action actuelle. Lorsque les dates diffèrent, le panneau rappelle la journée consultée et celle du service. **Voir cette journée** ramène au détail du service courant.

La journée consultée présente le réalisé enregistré, le prévu, les pauses, la chronologie et la validation éventuelle. Les segments encore ouverts ne sont pas inclus dans ces durées enregistrées ; leur estimation provisoire figure dans la Badgeuse. Les heures de chaque événement restent accompagnées de leur date. Une session ouverte conserve sa journée. Pour une nouvelle entrée, Tempo cherche d’abord le service publié en cours dans cette équipe : sa date de début devient la journée de service, même si l’entrée est pointée après minuit. Sans service publié en cours, le fuseau et l’heure de changement de journée configurés déterminent cette date. Aucune marge de retard n’est déduite. L’heure brute du pointage reste conservée.

Un responsable peut choisir une personne de son périmètre pour lire sa journée et traiter ses corrections. Les boutons de pointage personnel n’apparaissent pas pendant la consultation d’un collègue.

## Suivi d’équipe et bilan collectif

**Suivi d’équipe** (`/equipe-maintenant`) présente un instantané daté des équipes autorisées. **Actualiser** relit les sources. Chaque personne a un état expliqué, sa source et un lien **Voir la journée**.

Les sources restent distinctes : pointages enregistrés, correction approuvée, planning publié, absence confirmée dans Tempo ou paramètres de l’équipe. **L’absence de pointage ne prouve pas une absence.** « Attendu au planning » décrit un service prévu sans entrée enregistrée. « Absence prévue » provient d’une absence confirmée. Repos planifié, prévu non publié, pointage désactivé et situation à vérifier ont leurs propres états. La tolérance de durée ne déclare aucun retard. Une session d’un autre jour est signalée à vérifier, sauf si elle correspond au service de nuit publié encore en cours.

**Rechercher une personne** filtre par nom ou prénom ; **État** cible ensuite les lignes affichées. Les compteurs suivent la recherche ; le filtre d’état réduit la liste. Les compteurs de situation concernent les personnes de l’équipe sélectionnée.

La file **Corrections à traiter · équipes gérées** réunit séparément les propositions en attente de **toutes les dates et équipes autorisées**, indépendamment des filtres de situation. Elle exclut les propres corrections du responsable. **Examiner la correction** ouvre la journée concernée ; **Afficher les corrections suivantes** poursuit la liste.

Le bilan d’une journée passée reste accessible dans **Badgeuse → Bilan de l’équipe** (`/pointage?teamId=…&vue=equipe`). Choisissez la journée puis **Afficher** pour comparer prévu, réalisé, manquants, séquences incomplètes, écarts, corrections et validation. Le nom d’une personne ouvre son détail. Cette synthèse collective est chargée uniquement lorsque cette vue est demandée.

## Pointages à examiner sur une période

La file **Pointages à examiner**, dans **Suivi d’équipe**, permet aussi de relire l’équipe sélectionnée sur une période de 1 à 31 jours (trente jours par défaut). Les filtres par nom et motif sont appliqués avant la pagination de vingt journées. Les compteurs suivent la période et la recherche par nom.

Les motifs distinguent correction en attente, sortie à vérifier, journée incohérente, prévu sans pointage, écart de durée et sources à vérifier. Un service publié encore en cours est exclu des sorties à vérifier et des prévus sans pointage. Une réalisation explicitement corrigée à zéro reste une réalisation connue. La tolérance applicable à la journée conserve son sens de comparaison des durées.

**Examiner la journée** ouvre le détail existant. Une validation actuelle retire la journée de la file ; une nouvelle source peut la rendre de nouveau examinable. Les propres journées du responsable sont exclues, les traces des comptes archivés conservées. Cette file est en lecture seule : elle ne corrige et ne valide rien automatiquement.

## Paramètres par équipe : règle actuelle et changements programmés

Le pointage est optionnel et désactivé par défaut. Dans **Administration → Paramètres de la badgeuse** (`/admin/badgeuses`), choisissez l’équipe. **Aujourd’hui** montre la règle en vigueur, **Changement de journée** son heure et **Changements programmés** le nombre de révisions futures. L’historique distingue **En vigueur**, **Programmée** et **Historique**.

Le formulaire prépare une nouvelle révision à partir de la dernière version enregistrée, qui peut être future. Vérifiez les valeurs et la date d’application avant d’enregistrer :

- **Applicable à partir du** : date de la nouvelle règle.
- **Fuseau horaire** : fuseau utilisé pour rattacher les entrées aux journées.
- **Heure de changement de journée** : saisie **HH:mm**. En dehors d’un service publié en cours, à 04:00 une entrée à 03:30 appartient à la veille. Un service publié en cours est prioritaire pour déterminer la date de service. Cette heure n’est pas le début du service planifié.
- **Tolérance d’écart de durée (minutes)** : comparaison entre réalisé et prévu, sans arrondi des heures ni seuil de retard.
- **Activer le pointage pour l’équipe** et **Autoriser le pointage personnel sur le web** : les deux options permettent les nouvelles entrées dans Tempo.

Chaque enregistrement crée une révision, contrôlée par la version précédente. La date d’application ne peut pas être passée dès qu’une trace de pointage ou correction existe dans l’équipe. Une équipe sans historique peut recevoir sa date initiale. Une révision future attend sa date d’application.

Une journée déjà pointée conserve la règle de son entrée, même après une révision du même jour. Pause, reprise et sortie d’une session ouverte conservent sa journée de service, son fuseau et sa règle ; désactiver le pointage empêche les nouvelles entrées sans empêcher de terminer cette session. Ces principes s’appliquent aux horaires de bureau comme aux cycles.

## Prévu et calcul des durées

Aucun horaire publié signifie **prévu inconnu**, jamais un manquant supposé. Une fenêtre publiée sans service prévoit zéro. Le prévu vient des services actifs publiés, avec les absences confirmées déduites. Pour une absence partielle, la pause non horodatée du planning est répartie proportionnellement ; cette convention concerne le prévu. Les pauses réellement pointées sont déduites selon leurs instants exacts.

Les durées utilisent les millisecondes écoulées, y compris aux changements d’heure. L’affichage réduit les durées à la minute écoulée ; le calcul d’écart et la validation conservent leur précision. La tolérance configure uniquement le constat d’écart. Tempo n’applique aucune convention d’heures supplémentaires, majoration ou règle de paie. Le décompte des congés garde sa convention en jours.

## Corrections et validation

**Proposer une correction justifiée** décrit l’intégralité d’une journée, avec justification, via des lignes date/heure et types lisibles. Le fuseau de la journée est explicite ; une heure locale inexistante ou ambiguë est refusée. Une proposition vide signifie zéro réalisé. Bornes techniques : 64 événements corrigés, 36 heures de plage et 512 événements calculés par jour. Ces limites ne sont pas des règles de durée du travail.

Dans **Avant / Après**, comparer le travail, les pauses et la durée entre 22 h et 6 h. Quand un service franchit minuit, dater la sortie du jour où elle a eu lieu. Au retour à l’heure d’hiver, conserver la ligne d’origine pour un instant ambigu déjà enregistré. Le contrôle de la proposition ne crée aucune demande. Saisir une justification puis choisir **Transmettre au responsable**. Si les sources changent, recharger la journée et comparer les nouvelles valeurs avant de recommencer.

Les événements bruts ne sont jamais modifiés par les services. Une correction approuvée remplace les événements concernés dans le calcul ; les nouveaux pointages restent visibles. Une autre personne habilitée approuve ou refuse la proposition, sans auto-approbation. Une correction qui chevauche une autre présence est refusée.

Une empreinte couvre événements bruts, dernière correction approuvée, règle et prévu. Une nouvelle source empêche l’approbation d’une proposition dépassée et rend caduque la validation de journée. L’ancienne proposition peut être refusée après relecture, puis renouvelée. Les traces d’origine restent consultables.

La validation d’une journée enregistre la durée exacte et l’empreinte des sources. Elle exige une séquence terminée et aucune correction en attente. Elle reste distincte de l’approbation d’une correction : c’est un constat managérial, sans traitement de paie.

## Droits et notifications

Les droits existants sont utilisés : `team.manage`, ou `coverage.rule.manage.assigned` avec responsabilité effective (manager, éditeur OWNER ou DEPUTY) sur l’équipe. L’organisation vient du compte authentifié, jamais d’un champ envoyé par le client. Un salarié actif peut pointer pour lui-même dans ses équipes autorisées. Les propres traces historiques restent consultables après la fin d’un rattachement, sans autoriser de nouveaux pointages hors périmètre.

Les actions sont auditées sans justification privée ni secret dans l’audit. Une notification interne idempotente signale la demande de correction aux responsables effectivement habilités et la décision au salarié, selon leurs préférences. Aucun email de pointage n’est envoyé.

## Bilan de la semaine ou du mois

Dans **Bilan par semaine ou par mois**, choisir la période puis une date.
Développer la ligne d’une personne et ouvrir le jour concerné pour lire la
chronologie. La vue d’équipe requiert les droits sur le périmètre sélectionné.
Le prévu connu, le temps enregistré, les pauses, les écarts et la validation
restent distincts. Une journée sans prévu connu n’est pas un prévu à zéro ;
une session ouverte reste provisoire. Le détail d’une personne renvoie à ses
journées. Les corrections reprennent les événements effectifs, y compris une
correction approuvée, et affichent les différences avant envoi.

**Suivi d’équipe** se rafraîchit lorsqu’il est visible et à la reprise de focus,
en conservant les filtres. L’heure de lecture et l’état périmé restent visibles.

## Rappels optionnels de sortie oubliée

Dans les règles de badgeuse de l’équipe, activer les rappels permet de notifier
un membre après la fin d’un service publié dont la session reste ouverte. Le
délai, les heures de silence et une remontée facultative au responsable se
paramètrent. Les notifications restent dans Tempo et respectent la préférence
individuelle de rappels. L’activation ne reprend pas les sessions antérieures
à cette révision. Aucune sortie ni absence n’est créée automatiquement.

Le job dédié utilise `tempo-attendance-reminders.timer`, toutes les cinq minutes.
Sur une installation existante, son activation par l’exploitant est distincte
de l’activation des rappels par équipe. Les mises à jour conservent l’état du timer.
