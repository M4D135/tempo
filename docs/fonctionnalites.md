# Configurer les fonctionnalités de Tempo

Le point d’entrée est **Administration → Fonctionnalités**. Les paramètres de
congés, horaires, cycles et badgeuse restent dans leurs écrans métier.

## Entreprise et équipes

- L’entreprise détermine les fonctionnalités disponibles.
- Une équipe hérite de ces choix, ou désactive une fonctionnalité pour elle seule.
- Une équipe peut demander une activation, mais ne peut pas contourner un arrêt
  décidé pour l’entreprise ou une dépendance désactivée.
- Les fonctions communes (messagerie privée, exports, abonnements calendrier,
  anniversaires, décors et vacances scolaires) se règlent pour l’entreprise.

Les profils proposés préparent un ensemble de choix. Le responsable examine les
changements puis enregistre explicitement. Un profil ne change jamais les horaires,
les règles de pointage, les cycles ou les personnes affectées à un groupe.

Une activation n’accorde aucun droit supplémentaire. L’administration peut modifier
l’entreprise ; un responsable autorisé peut configurer les équipes de son périmètre.
Une modification concurrente oblige à recharger les choix avant d’enregistrer.

## Fonctions et dépendances

| Ensemble | Choix disponibles |
| --- | --- |
| Congés | Demandes, aide au choix des dates, passations et relais |
| Soldes | Demandes de correction, projection |
| Planning | Planning et cycles, groupes de rotation, échanges et remplacements, équilibre des horaires, cahier de relève |
| Pointage | Pointage, badgeuse web personnelle, corrections, vérification des journées |
| Calendrier | Événements d’équipe, abonnements, vacances scolaires |
| Communication | Messagerie interne, messages du jour |
| Ambiances | Anniversaires, décors saisonniers |
| Pilotage | Exports, veille des compétences critiques |

L’aide au dépôt et les relais dépendent des demandes de congés. Les groupes,
échanges et comparaisons d’horaires dépendent du planning. Les options de badgeuse
dépendent du pointage. **Le pointage peut fonctionner sans planning** ; la comparaison
aux horaires attendus nécessite des horaires définis ou déjà publiés.

## Ce que fait une désactivation

Tempo retire les nouvelles actions et leurs raccourcis, et les refuse également
côté serveur. Un lien direct ne permet pas de contourner le réglage. Les écrans
d’historique restent disponibles selon les droits habituels.

- Les horaires déjà publiés, les groupes, les brouillons, les absences, les
  pointages bruts et les soldes sont conservés.
- Une présence ouverte peut être terminée, y compris après une pause. Une
  nouvelle entrée est refusée.
- Les demandes déjà reçues restent à décider, annuler ou raccourcir. Un brouillon
  de congé ne peut plus être modifié ou soumis ; une demande à corriger peut être
  annulée si la fonctionnalité reste arrêtée.
- Un échange de créneaux déjà proposé reste à traiter ; aucune nouvelle
  proposition ou remplacement direct ne peut être créé.
- Les corrections historiques de pointage restent possibles selon l’option
  dédiée et les preuves de la journée. Une ancienne règle horaire ne suffit pas
  à créer une nouvelle journée après l’arrêt.
- Un abonnement calendrier désactivé est suspendu, sans suppression de son lien.
- Les événements passés restent consultables dans le calendrier. Les événements
  à venir sont masqués pour les équipes qui désactivent cette fonction.
- Les rappels d’événements et les nouvelles alertes de projection suivent leurs
  fonctionnalités. Les notifications de décisions déjà engagées restent utiles.

Les comptes, les droits, l’audit et son export, la sécurité, les écritures de solde, les
acquisitions et les clôtures constituent le socle de fonctionnement. Désactiver
les congés ne supprime donc pas les droits acquis.

## Installation sur une organisation existante

La migration ajoute les tables de configuration sans changer les données ni les
réglages existants. En l’absence de choix enregistré, Tempo reprend le comportement
antérieur, y compris l’état existant de la messagerie et des messages du jour.
La badgeuse nécessite toujours une politique de pointage explicitement configurée
pour l’équipe. Aucun nouveau dispositif matériel ou connecteur n’est introduit.

## Configuration guidée

**Administration → Équipes → Configurer l’équipe** réunit outils, horaires,
affectations, badgeuse et vérification. La date choisie pilote les contrôles :
une règle future ne vaut pas pour aujourd’hui. Les formulaires préviennent
avant de perdre une saisie pendant un changement de page ou d’équipe.

Le **Cahier de relève** est initialement désactivé. Son activation est explicite
dans les fonctionnalités, avec le planning comme dépendance. Les lectures
confirment une version publiée précise. Les rappels de sortie oubliée restent
eux aussi désactivés ; ils se règlent dans les politiques datées de pointage.
