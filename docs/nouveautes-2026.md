# Relevé des évolutions 2026 — phases 1 et 2

Le dossier complet de ce qui a été livré, dans l'ordre des demandes.
Chaque ligne indique où vit la fonctionnalité et comment la vérifier.

## Phase 1 — socle (15 août, matin)

| # | Demande | Livré | Où |
|---|---|---|---|
| 1 | Dashboard dédié aux chefs/managers, distinct du perso | Centre de pilotage complet | Menu → Pilotage |
| 2 | Noms complets, sans troncature ni « … » | Retiré de toutes les listes de personnes | Accueil, pilotage, pré-validations, projections |
| 3 | Droits managers sur les MOTD de toutes leurs équipes affectées | Périmètre étendu : managées + co-gérées + rattachées | Administration → Messages du jour |
| 4 | Authentification SSO | OIDC générique (PKCE, JWKS, état signé) ; inactif sans configuration | Variables OIDC_* + bouton page de connexion |
| 5 | Vacances scolaires dans les calendriers | Zones A/B/C jusqu'en 2027-2028, Corse jusqu'en 2026-2027, sources et fraîcheur contrôlées | Administration → Jours fériés → Vacances scolaires |
| 6 | Consulter les autres équipes selon les droits | Permission calendar.view.all accordée au rôle Employé | Sélecteur d'équipe du calendrier |
| 7 | Messagerie interne facultative | Interrupteur par organisation | Administration → Modules & ambiances |
| 8 | « Un bon centre de contrôle » : infos, graphiques | KPI, présence 14 jours (SVG), frise des absences, couverture par équipe avec seuils | Pilotage |
| 9 | Raccourcis du menu admin sur le dash manager | Tuiles filtrées par droits effectifs (module partagé) | Pilotage → Gérer l'outil |
| 10 | Tout désactivable finement, aussi par utilisateur — « système ACL Active Directory » | Surcharges ALLOW/DENY par compte, refus prioritaire | Utilisateurs → Permissions individuelles |
| 11 | Managers : s'attribuer leurs équipes, jamais celles d'un autre | Prise d'orphelines atomique, release | Menu → Mes équipes |
| 12 | Demandes de remplacement entre managers | Cessions négociées (proposition, acceptation, refus, annulation, garde concurrente) | Mes équipes |
| 13 | Management cloisonné mais souple et complet | Périmètre serveur unique : managées ∪ co-gérées ∪ rattachements datés | Partout (MOTD, pilotage, cessions) |

## Phase 2 — chaleur et documentation (15 août, après-midi)

| # | Demande | Livré | Où |
|---|---|---|---|
| 14 | Bandeau LED : type, couleurs, taille du bandeau, taille et type de police | Par équipe : fond, texte (contraste vérifié ≥ 4,5), 4 polices, corps 70-160 %, 3 hauteurs | Messages du jour → Apparence |
| 15 | Anniversaire : déco spéciale pour la personne, alertes pour les autres | Carte du jour J + alerte collègues (prénoms opt-in, jamais l'âge) | Accueil + Modules & ambiances |
| 16 | Thèmes de saisons (Noël, Pâques…), petite déco sur les dashboards | 12 moments datés, flottement discret, prefers-reduced-motion respecté | Accueil |
| 17 | Tout tester via le menu admin | Laboratoire : LED réglable, anniversaires (substituts ‹prénom›), chaque saison | Administration → Modules & ambiances |
| 18 | Accueil public refait : captures dark/light + explications | Section « Nouveautés 2026 », 6 captures régénérées sur la nouvelle UI | Page publique |
| 19 | Énorme doc : noob + développeur métier, doc d'amélioration/entretien, audit sécurité, dossier complet servi dans le menu admin | Ce dossier (9 documents), lecteur markdown sûr | Administration → Documentation |
| 20 | « Vire cet exemple » (prénoms de démo figés) | Substituts ‹prénom›, plus aucun nom propre | Laboratoire |
| 21 | Célébrations paramétrables (couleur, emoji…) | Emoji (8 préréglages + libre), couleur d'accent, carte/alerte/saisons on-off, densité | Modules & ambiances → Célébrations |
| 22 | Messagerie désactivée → retrouver l'interrupteur | Les réglages ne disparaissent plus avec le module | Modules & ambiances |
| 23 | Ordre des items de la colonne, mode déplacement | Mode « Modifier » de la barre latérale, ↑/↓, persisté par compte | Barre latérale → Modifier |
| 24 | Grouper ambiances/LED/modules/messages du jour (doublons) | Fusion en une surface unique, redirection de l'ancienne | Administration → Modules & ambiances |
| 25 | Sites et agences : définition, infos utilisateurs, carte | CRUD admin (adresse, coordonnées, calendrier férié), carte Leaflet/OSM, site sur profil et listes | Administration → Sites & agences ; Menu → Sites & agences |
| 26 | Toutes les agences assurance maladie des Bouches-du-Rhône | 16 sites réels insérés : 14 accueils géocodés + siège La Valmante + site Alexis-Carrel | Sites & agences (carte) |

## Compléments du soir (15 août)

| # | Demande | Livré | Où |
|---|---|---|---|
| 27 | SSO configurable depuis le menu admin | Réglages en base (secret masqué), repli env, activation sans redéploiement | Administration → Connexion SSO |
| 28 | Chercher les sites CPAM sur les cartes | Site Alexis-Carrel identifié et renommé « Les Chartreux », géocodé (16/17 sur la carte) | Sites & agences |
| 29 | Maximum de commentaires et de doc devs | Passe sur les fichiers porteurs (auth, ACL, fenêtre calendrier, nav) + parcours de lecture | `guide-developpement.md` |
| 30 | Tout configurable dans le menu admin | SSO rejoint modules, célébrations, ambiances, écoles : plus aucun réglage n'exige un redéploiement | Administration (toutes surfaces) |

## État au 15 août soir

- Production : release 20260815T100852+, santé OK, migrations appliquées.
- Qualité : 511 tests automatisés verts, lint/typecheck/build propres.
- Historique : ~15 commits descriptifs sur la journée, tout déployé.

## Limites connues assumées

- Le SSO est **prêt et administrable** mais pas encore actif : il attend vos
  identifiants de fournisseur (Entra ID, Google…) dans
  Administration → Connexion SSO.
- Les adresses des ~15 pôles de production internes et plateformes
  téléphoniques CPAM 13 ne sont pas publiques dans les annuaires : seuls le
  siège (La Valmante) et Alexis-Carrel sont en base — la liste réelle se
  saisit en quelques clics dans l'admin.
- La passe exhaustive de commentaires du code historique n'a pas été faite
  sur toute la profondeur : les nouveaux modules sont commentés, et la doc
  technique couvre les invariants ; une passe dédiée reste recommandée
  (voir guide-developpement.md, §contribuer).
- Recommandations de l'audit sécurité ouvertes : 2FA, notifications email,
  rate-limit partagé, liaison oidc_sub, sauvegardes externalisées
  (audit-securite-2026-08.md, §3).
