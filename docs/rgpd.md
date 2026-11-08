# Données personnelles dans Tempo — brouillon à valider

> **Brouillon à valider par David.** Ce document décrit ce que le code de
> Tempo fait des données personnelles, tel qu'il a été lu le 4 octobre 2026
> (branche `cowork/audit-2026-10-02`), puis remis en accord avec le code des
> lots 17 à 19 après leur relecture croisée. Ce n'est ni un avis juridique, ni un
> texte d'information prêt à publier, ni une déclaration de conformité. Il
> sert de base de travail pour le registre des traitements (RGPD, article 30)
> et pour le texte d'information que l'organisation saisit dans
> **Administration → Confidentialité et accessibilité** (constat R3).
> Les mentions « à compléter » relèvent de l'organisation, pas du code.

## 1. Rôles

| Rôle | Qui | État |
|---|---|---|
| Responsable de traitement | L'organisation qui utilise Tempo | à compléter |
| Délégué ou référent données personnelles | — | à compléter |
| Hébergement | Serveur privé virtuel (VPS, `deploy/vps/`), base PostgreSQL sur ce serveur | prestataire et localisation à compléter |
| Envoi d'e-mails | Prestataire SMTP | activation reportée par David le 04/10/2026 ; configuration absente lors du contrôle VPS, aucun envoi réel validé |
| Sauvegardes | Sauvegardes locales au VPS et restauration de contrôle isolée ; copie chiffrée hors site facultative | David conserve les sauvegardes sur le VPS (04/10/2026). Copie hors site désactivée. La perte du VPS reste un risque non couvert. |

Tempo ne charge aucune ressource externe dans le navigateur : politique de
sécurité `default-src 'self'` (`src/proxy.ts`), polices servies par
l'application. Aucun outil de mesure d'audience, aucun cookie tiers.

## 2. Personnes concernées

- Les personnes qui ont un compte : collaborateurs, responsables,
  administrateurs, auditeurs.
- Les personnes qui demandent un accès par le formulaire public
  (`/demande-compte`).

## 3. Données traitées et finalités

| Finalité | Données (modèles Prisma de `prisma/schema.prisma`) |
|---|---|
| Comptes et organisation des équipes | `User` : prénom, nom, nom affiché, e-mail professionnel, rôle, statut, équipe, site, responsable, rythme de travail, fuseau, préférences de notification et d'affichage ; empreinte du mot de passe (bcrypt) ; avatar (emoji, couleur, image importée facultative) ; date de naissance facultative et son affichage choisi par la personne. `TeamMembership`, `UserAclRole`, `UserPermissionOverride`. |
| Congés et absences (pré-validation ; la décision définitive reste dans l'outil RH officiel, `src/server/services/leave-requests.ts`) | `LeaveRequest` : dates, type, quantité, commentaire public, **motif privé facultatif**, remplaçant, note de passation ; `LeaveRequestEvent`, `ApprovalStep`, `LeaveHandover`, `Delegation`. |
| Soldes de congés | `LeaveBalanceAccount`, `LeaveBalanceTransaction` (grand livre), `BalanceAdjustmentRequest`. |
| Pointage et décompte du temps de travail | `AttendancePunch` : instant, journée de travail, fuseau, équipe, source web. Ni géolocalisation, ni photo, ni biométrie, ni adresse IP (rapport H, partie vérifiée saine). `AttendanceCorrection` (justification en texte libre), `AttendanceDayApproval`. |
| Planning et continuité de service | `TeamShift`, `TeamPlanningDraft`, `ShiftSwapRequest` (message libre), `ShiftHandover` et ses révisions et lectures (consignes, incidents, suites), `UserSkill` et `UserSkillRevision`, `TeamEvent`. |
| Communication interne | `Message` (messagerie interne), `Notification`, `EmailOutbox` (file d'envoi), message du jour. |
| Traitement des demandes d'accès | `AccountRequest` : prénom, nom, e-mail, message libre, décision. |
| Sécurité et traçabilité | `Session` : empreinte SHA-256 du jeton, expiration, navigateur (user-agent tronqué à 255 caractères). `AuditEvent` : auteur, action, objet et contexte de chaque action significative, dont la lecture d'un motif privé par un tiers (`leave_request.private_reason_read`, section 6) et chaque export (`export.*`, dont `export.personal` et `export.attendance`), toujours sans leur contenu ; les échecs de connexion SSO sont enregistrés hors organisation avec l'adresse IP (`src/lib/audit.ts`). `CalendarSubscription` : empreinte du jeton d'abonnement. `JobRun` : suivi des tâches planifiées (tâche, état, horaires, compteurs, code d'erreur technique), sans donnée personnelle (`src/server/domain/job-runs.ts`). Journal applicatif (pino, `src/lib/logger.ts`) : les échecs de connexion locale y figurent avec l'adresse IP et une empreinte courte de l'e-mail ; mots de passe, motifs privés, cookies et en-têtes d'autorisation y sont masqués. |

Base légale de chaque finalité : à compléter par l'organisation.

## 4. Durées réellement appliquées

La purge est faite par `scripts/run-retention.ts`, lancé chaque jour à 4 h 30
(heure de Paris) par `deploy/vps/tempo-retention.timer`. Ce minuteur est actif
en production au contrôle du 04/10/2026. La simulation protégée en lecture seule
ce jour ne compte que sept sessions expirées ; aucune donnée métier à purger.
Les durées par défaut viennent de
`DEFAULT_RETENTION` (`src/server/domain/retention.ts`) ; chaque organisation
peut les modifier dans **Administration → Rétention RGPD**.

| Données | Durée par défaut | Point de départ |
|---|---|---|
| Notifications | 365 jours | création |
| Journal d'audit de l'organisation, traces de lecture du motif privé et d'export comprises | 1 825 jours (5 ans) | création |
| Échecs de connexion hors organisation (avec IP) | 365 jours (`GLOBAL_AUDIT_DAYS`, non réglable) | création |
| Demandes de congé en brouillon, retirées, annulées ou refusées | 730 jours | dernière modification |
| Messages internes | 365 jours | envoi |
| Demandes de compte acceptées ou refusées | 365 jours | décision (une demande en attente est gardée) |
| Pointages, validations, corrections, services planifiés, plannings, échanges et relèves (`operationsDays`) | 1 825 jours, 365 au minimum (article D3171-16 du Code du travail) | journée de travail |
| Sessions | 7 jours de validité (`SESSION_TTL_HOURS`) ; supprimées à la purge suivant leur expiration | ouverture |
| File d'e-mails terminés | 30 jours (`EMAIL_RETENTION_MS`) | fin de traitement |
| Suivi des tâches planifiées (`JobRun`, sans donnée personnelle) | 90 jours (`JOB_RUN_RETENTION_DAYS`, non réglable), purgés par la même tâche | début de l'exécution |
| Sauvegardes de la base | au-delà de 30 jours, sauf les trois derniers jeux vérifiés (`deploy/vps/backup.sh`) | sauvegarde |
| Copies faites avant chaque rafraîchissement DEV : dump PROD complet (`tempo_prod-before-dev-refresh-*`) et archive des uploads DEV (`uploads-dev-before-refresh-*`) | 30 jours, sans exception (`deploy/vps/backup.sh`) | copie |
| Copies hors site chiffrées (si activées) | aucune suppression côté destination par `deploy/vps/backup-offsite.sh` : durée à fixer avec la destination | copie |

**Sans échéance automatique à ce jour** (lecture du code, à trancher) :

- demandes de congé **approuvées**, motif privé compris ;
- soldes et écritures du grand livre ;
- comptes désactivés ; la suppression applicative efface l'identité, les accès,
  les textes libres concernés et l'adresse dans les traces ciblées, tout en
  préservant l'historique métier anonymisé et le grand livre ;
- compétences et leur historique, délégations, événements d'équipe,
  messages du jour, abonnements calendrier révoqués, imports ;
- journaux système du serveur (durée fixée par la configuration de journald,
  non vérifiée) ;
- e-mails présents dans les données d'audit jusqu'à la purge de l'audit.

## 5. Cookies et stockage dans le navigateur

| Nom | Rôle | Caractéristiques |
|---|---|---|
| `tempo_session` (nom réglable par `SESSION_COOKIE_NAME`) | maintenir la connexion | `HttpOnly`, `SameSite=Lax`, `Secure` en production, 7 jours |
| `tempo:pref:*` | préférences d'affichage (thème, police, vues du calendrier, navigation, accueil) | `HttpOnly`, un an |
| `tempo-theme` (stockage local) | thème clair ou sombre | navigateur seulement |
| `tempo:texte-vu:<lien>` (stockage local) | ne plus proposer le lien vers l'information sur les données à l'ouverture de la badgeuse une fois le texte consulté | navigateur seulement, simple commodité d'affichage |

Tous servent au fonctionnement demandé par la personne ; aucun ne sert à la
mesure d'audience ou à la publicité.

## 6. Destinataires dans l'application

- La personne elle-même.
- Ses responsables et les personnes habilitées, selon les rôles et
  permissions de l'organisation (`src/server/acl/permissions.ts`) et les
  équipes dont elles ont la charge.
- Le motif privé d'une absence : la personne qui l'a écrit, et les comptes
  qui ont le droit « Voir toutes les demandes » (`request.view.all`). Chaque
  lecture par un tiers est journalisée (`leave_request.private_reason_read`,
  `src/server/services/private-reason-access.ts`) : une trace par lecteur,
  par demande et par jour civil du lecteur, avec le canal (page ou API) et la
  personne concernée, jamais le motif ; l'écran prévient le lecteur. Une
  demande réattribuée au responsable par l'ancien offboarding garde le motif
  du partant : son nouveau titulaire le lit comme un tiers (sans ce droit, il
  ne le reçoit pas, et la reprise du formulaire ne lui rend ni ce motif, ni le
  commentaire, ni les consignes de relais du partant) ; la trace désigne le
  partant.
- Les exports CSV et ICS sont journalisés (`export.*`) et n'incluent pas le
  motif privé.
- Décompte de pointage d'une équipe (CSV, `/api/v1/exports/pointage`) :
  réservé aux responsables habilités (droit `team.manage`, ou
  `coverage.rule.manage.assigned` pour les équipes dont ils sont responsables
  ou suppléants). Il contient, par personne et par jour, l'e-mail, le nom,
  les minutes pointées et de pause, le temps prévu, l'état et la validation
  de la journée et les repères de durée du travail, sans motif ni type
  d'absence. Chaque export est journalisé (`export.attendance` : équipe,
  période, volume).
- La personne elle-même : export CSV de son propre décompte depuis le profil
  (`/api/v1/me/attendance-statement`, mêmes colonnes sans e-mail ni nom, une
  ligne par équipe et par jour, un mois au plus), journalisé de la même façon
  (`export.attendance`, périmètre `self`) ; export JSON consolidé de ses
  données (section 7), qui contient ses motifs privés et ne va qu'à elle.
- Environnement de développement : `deploy/vps/refresh-dev-from-prod.sh`
  remplace DEV par une copie de PROD, anonymisée avant la bascule
  (`src/server/services/dev-anonymization.ts` : identités, mots de passe et
  textes libres ; sessions, abonnements calendrier et file d'e-mails vidés).
  Les photos de profil ne sont pas copiées. DEV est joignable derrière une
  authentification du serveur web.
- Hors application : hébergeur, prestataire SMTP s'il est activé — à
  compléter.

## 7. Exercice des droits : ce que l'application permet aujourd'hui

| Droit | Dans Tempo | Hors Tempo |
|---|---|---|
| Accès | Profil, « Mes congés », badgeuse et bilan de pointage ; export CSV de ses propres demandes ; export CSV de son décompte de pointage (section 6). Export JSON consolidé depuis la carte « Vos données » du profil (`/api/v1/me/export`) : profil, demandes d'absence avec leurs motifs privés, étapes de pré-validation et historique, soldes et écritures, demandes de correction de solde, pointages, corrections et journées validées. Une demande transférée au départ d'une autre personne y figure sans les textes de celle-ci. Les autres données de la personne n'y figurent pas, notamment planning, échanges de service, délégations, abonnements au calendrier, rattachements aux équipes, messagerie et notifications : la carte et le fichier renvoient vers l'administration. Chaque export est journalisé (`export.personal`, volumes seulement), cinq au plus par quart d'heure. | demande écrite à compléter, notamment pour les données absentes de l'export |
| Rectification | Profil : avatar, date de naissance et son affichage, préférences ; corrections de pointage justifiées ; le reste par l'administration. | — |
| Effacement | Suppression d'un compte par l'administration, partielle à ce jour (section 4). | — |
| Limitation, opposition, portabilité | Aucun parcours dédié. | à compléter |
| Réclamation | — | CNIL ; coordonnées à reprendre dans le texte d'information |

Contact pour exercer ces droits : à compléter.

## 8. Ce qu'il reste à décider

1. Identité du responsable de traitement, du contact et du délégué.
2. Base légale de chaque finalité ; analyse d'impact pour le suivi d'équipe
   en direct (rapport H, partie non couverte).
3. Durée de conservation des congés approuvés, des soldes et des comptes
   désactivés (section 4).
4. Hébergeur, localisation des données, prestataire SMTP et sauvegarde hors
   site ; transferts hors de l'Union européenne (aucun dans le code).
5. Information et consultation des représentants du personnel.
6. Rédaction et validation du texte d'information et de la déclaration
   d'accessibilité, puis saisie dans l'administration : Tempo n'en publie
   aucun par défaut.
7. Demandes déjà réattribuées par l'ancien offboarding : décision exécutée le
   04/10/2026, les 25 demandes concernées ont été rendues à leur auteur. Le
   chemin résiduel masque aussi le commentaire et la consigne de relais au
   titulaire transféré, sur le détail et dans la passation. La modification
   et le partage de cette passation sont refusés jusqu'à la réparation ; les
   originaux restent conservés. Ce point ne demande plus de décision.

Décision du 04/10/2026 : l'identité du responsable et les contacts seront
renseignés dans l'application, **Administration → Confidentialité et
accessibilité**. Aucun nom, contact ni texte public n'est inventé ou publié
automatiquement.
