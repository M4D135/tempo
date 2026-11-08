# Guide utilisateurs — Tempo en douceur

Tempo gère les congés et les présences de votre équipe : qui est là, qui
revient quand, et comment poser une absence sans formulaire interminable.
Ce guide part de zéro — aucun prérequis technique.

## 1. Se connecter

- Ouvrez l'adresse de votre organisation (ex. `https://tempo.example.fr`).
- **Compte + mot de passe** : saisissez l'email et le mot de passe transmis
  par votre administrateur. Au premier accès, Tempo exige un nouveau mot de
  passe : il n'est jamais réaffiché, choisissez-le vous-même.
- **SSO (si configuré)** : un bouton « Se connecter avec le SSO de
  l'organisation » apparaît au-dessus du formulaire. Un clic, vous vous
  authentifiez chez votre fournisseur (Microsoft, Google, clé interne…), et
  vous revenez connecté. Le mot de passe local reste la roue de secours.
- Mot de passe oublié ? Votre administrateur peut en générer un provisoire
  en quelques secondes.

## 2. L'accueil, votre tableau de bord personnel

L'accueil se concentre sur **vous** :

![Vue d'accueil — les soldes, la prochaine absence et l'équipe du jour](/screenshots/documentation-accueil.png)

- **Mes soldes** : jours disponibles, réservés (demandes en attente) et pris,
  par type de congé.
- **Prochaine absence** : dates, durée et relais éventuel.
- **Demandes en cours** : vos demandes en attente de décision.
- **Mes pauses, en un coup d'œil** : une lecture factuelle de vos vraies
  coupures — aucun score, aucun classement.
- **L'équipe aujourd'hui, par activité** : qui est présent ce matin / cet
  après-midi (les motifs restent privés).

Trois touches de chaleur, toujours discrètes :

- **Le bandeau LED du jour** (si votre équipe l'a activé) : un message qui
  défile, aux couleurs de l'équipe.
- **Votre anniversaire** : le jour J, une carte vous attend — votre date de
  naissance n'est jamais montrée aux autres, seulement le prénom si vous
  l'avez rendu visible dans votre profil.
- **Les saisons** : quelques emojis flottants (neige en hiver, fleurs au
  printemps, sapin en décembre…). Ils s'effacent si votre système demande
  la réduction des animations.

## 3. Poser un congé

1. Bouton **« Poser un congé »** (barre latérale ou bouton central mobile).
2. **Type** : congés payés, RTT… chaque type affiche votre solde et ses règles.
3. **Dates** : cliquez un début et une fin ; les demi-journées (matin /
   après-midi) se choisissent aux bornes. Le calcul en direct tient compte
   de votre rythme de travail, des jours fériés et du franchissement d'année.
4. **Impact équipe** : Tempo simule la couverture — un avertissement clair si
   le minimum de présents n'est plus tenu, jamais un blocage muet.
5. **Détails** : relais, passation, motif (facultatif et privé).
6. **Récapitulatif**, puis envoi. Votre manager reçoit la demande.

Suivi dans **Mes congés** : brouillon, en attente, pré-validé, refusé motivé,
annulation demandée, raccourcissement demandé. Tout est horodaté.

Astuce : dans le **calendrier**, sélectionnez directement une ou plusieurs
demi-journées — le formulaire arrive pré-rempli.

## 4. Le calendrier

Cinq lectures d'une même vérité : **planning** (une ligne par personne),
**semaine**, **mois**, **compacte** et **agenda**. La vue, l'équipe et les
filtres sont mémorisés dans votre profil — mêmes réglages sur tous vos
appareils.

![Le calendrier en vue mois — matin et après-midi distincts, fériés en doré](/screenshots/documentation-calendrier-mois.png)

- Le matin et l'après-midi restent distincts partout.
- Les couleurs et avatars suivent chaque personne.
- Selon vos droits, vous pouvez consulter d'autres équipes que la vôtre
  (sélecteur d'équipe en haut). Les types d'absence confidentiels restent
  masqués (« Absent »), quel que soit votre périmètre de lecture.
- **Jours fériés** : bandeau doré, aucun créneau planifié.
- **Vacances scolaires** (si activées) : jours teintés et légende — un repère
  pour poser vos congés familiaux, sans effet sur les décomptes.
- **Anniversaires** : n'apparaissent que si la personne l'a autorisé, et sans
  l'année ni l'âge.

### La vue Année : anticiper sur douze mois

La vue **Année** (`Vue → Année`) transforme le calendrier en heatmap : une
case par jour, sur douze mois côte à côte.

![La vue année en mode équipe — la heatmap et ses fenêtres à risque](/screenshots/documentation-calendrier-annee-equipe.png)

- **Équipe** : chaque case montre le taux d'absents face à l'effectif planifié
  (vert = présent, teintes chaudes = tension). Survolez une case : effectif,
  absents, fériés et vacances scolaires précis.
- **Par personne** : le détail d'un membre — présent, absent confirmé,
  pré-validation, hors équipe.
- **Fenêtres à risque** : en tête de page, les périodes où absences ×
  vacances scolaires × couverture minimale s'additionnent (badges haute /
  moyenne / faible). Aidez-vous-en pour renforcer, recruter ou répartir les
  refus.
- **Plein écran** (bouton en haut) pour le pilotage sur écran d'équipe, et
  **Imprimer / PDF** pour une relève papier : la coquille disparaît, les mois
  passent en deux colonnes, les couleurs restent.
- Densité **confort / compacte** et mode **équipe / membre** sont mémorisés
  dans votre profil, comme les autres réglages du calendrier.

## 5. La messagerie interne (si activée)

Si votre organisation a activé la messagerie : échangez avec un collègue ou
l'administration, conversations groupées par personne, compteur de non-lus
dans le menu. L'organisation peut désactiver le module à tout moment —
l'historique est conservé et revient à la réactivation.

## 6. Vous êtes manager ?

Votre accueil reste personnel. La gestion vit dans **Pilotage** (menu) :

![Pilotage — décisions, présences à 14 jours, couverture et absences à venir](/screenshots/documentation-pilotage.png)

- **À pré-valider maintenant** : la file de décisions avec urgence.
- **Présences prévues à 14 jours** : graphique présent / en attente / absent.
- **Couverture d'équipe aujourd'hui** : par équipe, matin et après-midi, seuil
  minimum marqué — le risque saute aux yeux.
- **Absences à venir** : une frise, une ligne par collaborateur.
- **Raccourcis d'administration** : uniquement ceux que vos droits autorisent.

Et **Mes équipes** : prenez la responsabilité d'une équipe orpheline,
proposez sa cession à un autre manager (il accepte ou refuse), rendez une
équipe. Vous ne pouvez jamais prendre l'équipe d'un autre — c'est négocié,
ou c'est non.

## 7. Profil et préférences

Avatar (emoji thématique ou image cadrée), anniversaire visible ou non,
rythme de travail (fixé par l'administration), préférences de notification,
thème clair/sombre. La palette de commandes **⌘K** atteint tout, au clavier.

## 8. En cas de souci

- « Trop de tentatives » : patientez quelques minutes (protection anti-force
  brute).
- Demande bloquée : vérifiez le message d'impact — il explique toujours quoi
  faire et à qui parler.
- Le reste : votre administrateur voit tout dans le journal d'audit.
