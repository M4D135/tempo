# Règles métier

Tempo fournit un **moteur configurable**. Il applique les règles que l'entreprise
configure — il ne détermine jamais la conformité d'une demande au droit du travail.

## Calcul de durée

Granularité : la demi-journée (0,5). Pour chaque jour de la période :

- jour férié du site ⇒ 0 (jamais décompté) ;
- jour non travaillé du rythme (week-end, mercredi d'un 80 %…) ⇒ 0 ;
- premier jour en « après-midi seulement » / dernier jour en « matin seulement » ⇒ 0,5 ;
- sinon matin (0,5 si travaillé) + après-midi (0,5 si travaillé).

Exemples vérifiés par les tests (`rust/duration.rs`) :

| Demande | Contexte | Décompté |
|---|---|---|
| vendredi → mardi | week-end non travaillé | **3 j** |
| lun 13/07 → mer 15/07 | mardi 14/07 férié | **2 j** |
| lun → ven | temps partiel sans mercredi | **4 j** |
| lun (après-midi) → mer (matin) | temps plein | **2 j** |
| 28/12 → 05/01 | fériés 25/12 et 01/01 | **6 j**, répartis 4 j sur l'année N et 2 j sur N+1 |

Combinaisons impossibles refusées : commencer un multi-jours par « matin seulement »,
finir par « après-midi seulement », matin+après-midi incohérents sur une journée unique.

## Grand livre des soldes

Un compte = (collaborateur, type, exercice de congés). La borne annuelle est
configurable avant la création des premiers comptes ; l’année désigne celle du
début de l’exercice, commun à tous les types. Le solde disponible est la **somme
signée** de transactions immuables — rien n'est jamais écrasé :

| Transaction | Signe | Quand |
|---|---|---|
| ALLOCATION / ACCRUAL / CARRYOVER / MIGRATION | + | droits (allocation, acquisition, report, reprise opérateur hors application) |
| RESERVATION | − | à la soumission (si la politique réserve) |
| RESERVATION_RELEASE | + | rejet, annulation, modification demandée, ou conversion à l'approbation |
| CONSUMPTION | − | à l'approbation |
| RESTITUTION | + | annulation d'une absence approuvée |
| ADJUSTMENT | ± | ajustement manuel d'un administrateur (justification obligatoire), ou crédit décidé d'un dossier de report maladie ou de fractionnement (une seule écriture par dossier) |
| EXPIRATION | − | péremption de droits |

Avec réservation à la soumission, le compte enregistre −N à cette étape.
L’approbation libère +N puis consomme −N. Une demande à cheval sur deux
exercices répartit les journées réellement décomptées entre les deux comptes.
Pour un exercice au 1er avril, le 31 mars 2027 après-midi relève de 2026 et
le 1er avril 2027 matin de 2027. Si ces deux demi-journées sont travaillées,
chaque compte consomme 0,5 jour. L’historique civil 2027 présente une seule
demande. L’annulation approuvée restitue les deux parts.

## Règles à décision humaine

Report maladie, fractionnement et ordre des départs dépendent du régime de
l'organisation (dispositions légales supplétives ou accord), que Tempo ne choisit
pas : chaque sujet reste « Non défini » tant que l'organisation ne l'a pas
renseigné dans Règles de congés applicables, et les fonctions correspondantes sont
alors refusées. Tempo ne calcule aucun de ces droits et ne classe personne : il
consigne des décisions humaines, versionnées et auditées. Un report maladie n'est
crédité qu'après la clôture de l'exercice d'origine, dans la limite de ce que cette
clôture a fait expirer et sur déclaration explicite que ces jours n'ont pas déjà été
reportés ; un fractionnement n'est crédité qu'une fois par personne, type et
exercice d'origine. L'information individuelle sur l'ordre des départs est une
date déclarée par l'employeur, jamais une preuve de réception. Le détail
d'exploitation figure dans `docs/maintenance.md`.

## Politiques par type d'absence

Configurables dans Administration → Types & politiques :

- suivi de solde (oui/non) et solde requis pour soumettre ;
- solde négatif autorisé avec découvert maximal ;
- réservation à la soumission (recommandé) ;
- délai de prévenance minimal en jours ;
- durée maximale consécutive ;
- seuil déclenchant une validation supplémentaire (n+2 ou admin) ;
- commentaire de demande toujours facultatif ;
- confidentialité : PUBLIC (type visible), MASKED (« Absent »), SENSITIVE
  (masqué + motif privé facultatif, visible par son auteur et les personnes
  autorisées à la vue globale).

## Workflow d'approbation

- Étape 1 : manager direct (sinon un administrateur). Jamais le demandeur lui-même —
  la demande d'un manager remonte à son propre manager, sinon à un admin.
- Étape 2 (si durée > seuil de la politique) : manager du manager, sinon admin.
- Les étapes sont **matérialisées à la soumission** : l'historique conserve le
  workflow réellement appliqué même si la configuration change ensuite.
- Délégations : résolution à un seul niveau (pas de chaîne), jamais vers le demandeur,
  tracées dans l'audit et sur l'étape (`delegatedFromUserId`).
- Une décision porte la version de la demande vue par l'approbateur ; toute décision
  sur version périmée est rejetée (verrouillage optimiste).

## Couverture

Simulée avant soumission et affichée à l'approbateur :

- **Équipe** : minimum de personnes disponibles par équipe (modes OFF/WARN/BLOCK) —
  BLOCK empêche la soumission ;
- **Compétences critiques** : si l'absence laisse moins de détenteurs disponibles que
  le minimum configuré (« Cette absence laisserait l'équipe sans personne référente
  pour PostgreSQL ») ;
- **Périodes sensibles** : chevauchement d'un gel de changements, d'une mise en
  production… (WARN ou BLOCK, globales ou par équipe).

## Confidentialité

- Le calendrier de tout le monde est visible par tout le monde (choix produit), mais
  un type MASKED/SENSITIVE s'affiche « Absent » sans le type ni le motif.
- Le motif privé n'est visible que du demandeur et de l'administration ; il n'apparaît
  ni dans les notifications, ni dans les exports, ni dans les journaux.
- Les exports neutralisent l'injection de formules et sont journalisés.
