# Tempo — continuité Badgeuse, groupes et planning visuel

Mis à jour le **8 septembre 2026**. Note de continuité pour le développement. Cadrage de David : « améliore à fond la partie pointeuse, cycles horaire des teams etc », complété par « améliore graphiquement ce gui ».

## Décisions de David à préserver

- Sa demande : **« juste une partie badgeuse dans Tempo »**.
- Retirer le connecteur ajouté par erreur. **Ne pas le réintroduire**, ni ajouter de matériel, SDK ou intégration externe.
- Le mode borne/tablette partagé a été explicitement refusé.
- **Reprise autorisée le 8 septembre 2026** : « on peut encore améliorer enormément ce projet, go go go ». Cette décision remplace le report du 6 septembre. Le premier lot Badgeuse/cycles/interface a été livré dans la release `20260908T162501`, commit `082f5d9`. Un nouveau « go » autorise ensuite groupes de rotation et planning visuel, avec suggestions de remplaçants et file des pointages. Vérifier la release active à chaque reprise.
- Garder un outil d’équipe unifié : planning, congés, relais, échanges et pointage. Excel sert uniquement à la reprise initiale.

Le lot utilise la session personnelle Tempo et le pointage web existant, accessibles aussi depuis un téléphone. Ce choix d’interface reste une décision d’implémentation, pas une exigence attribuée à David.

Le retrait de l’API du connecteur et de la gestion des appareils a été vérifié sur la release d7e6d73 au début de cette reprise. Les tables historiques associées restent conservées et dormantes : ne pas réintroduire le connecteur pour les utiliser. À la reprise, vérifier le commit et la release réellement actifs ; cette note n’atteste pas leur déploiement.

## Socle existant : réutiliser, ne pas reconstruire

| Acquis | Source principale |
| --- | --- |
| Pointage web à l’heure du serveur : Entrée, pause, reprise, Sortie ; transitions contrôlées, une seule session ouverte par personne, reprises idempotentes | [Écran Pointage](<../src/app/(app)/pointage/page.tsx>), [actions](<../src/app/(app)/pointage/actions.ts>), [service attendance](../src/server/services/attendance.ts) |
| Journée, événements, temps travaillé et pauses, corrections justifiées avec décision distincte, traces brutes conservées, validation de journée invalidée si ses sources changent | [Domaine attendance](../src/server/domain/attendance.ts), [tests PostgreSQL](../tests/integration/attendance.test.ts) |
| Synthèse responsable par équipe/jour : prévu, réalisé, écarts, corrections et validation ; règles de pointage datées par équipe | [Service attendance](../src/server/services/attendance.ts), [schéma](../prisma/schema.prisma) |
| Bureau et cycles datés, postes/compétences, brouillon corrigible, simulation et publication concurrente protégée | [Service team-planning](../src/server/services/team-planning.ts), [domaine](../src/server/domain/team-planning.ts) |

Le prévu provient du planning publié, absences confirmées déduites ; sans publication, il reste inconnu. Les instants réels déterminent les durées, y compris aux changements d’heure. Une nuit conserve sa date de service. Le décompte des congés garde la convention en jours existante : ne pas modifier les soldes à l’occasion de ce chantier.

## Lot implémenté le 8 septembre

- Badgeuse personnelle : état courant, actions autorisées, reçu à l’heure du serveur, estimation provisoire, rafraîchissement et accès à l’historique. L’action conserve son identifiant et son état initial quand la réponse réseau est perdue ; une action d’un ancien onglet ne peut pas créer une entrée ou fermer une nouvelle session.
- Suivi d’équipe : états sourcés, recherche insensible aux accents, filtres, compteurs, date de lecture et file des corrections de toutes les équipes gérées, toutes dates confondues. Les journées de comptes archivés restent accessibles au responsable lorsqu’elles possèdent des traces.
- Administration : saisie du changement de journée en `HH:mm`, règle actuellement en vigueur séparée des révisions futures, historique lisible. Aucun paramètre d’équipe existant n’est activé automatiquement.
- Accueil et navigation : état personnel horodaté, liens Badgeuse et Suivi d’équipe, accès direct aux corrections depuis le tableau de bord responsable.

### Extension cycles et horaires demandée dans la même session

- Exemples bureau/2×8/3×8 appliqués explicitement, sans écraser postes, compétences et seuils ; minima nouveaux à renseigner.
- Aperçu daté indicatif de quatorze jours et affectations guidées par jour de cycle ; préparation d’un vrai brouillon depuis la bonne période.
- Rotation publiée visible par personne et par tranches de sept jours, avec nuits et durées réelles ; liste détaillée conservée.
- Entrée rattachée au service publié actif lorsqu’il existe, même après minuit ou avant l’heure de changement de journée ; sinon règle horaire configurée. Sessions ouvertes et horodatages bruts préservés, corrections compatibles.
- Durées réelles contrôlées autour des changements d’heure : aucune pause supérieure à la durée réelle, aucun prévu négatif publiable. Les sources du prévu entrent dans l’empreinte des corrections et validations.
- Équipe principale cohérente entre accueil et badgeuse ; une affectation datée peut finir civilement pendant un service de nuit encore légitime.

### Interface

- Hiérarchie commune des titres, cartes, statistiques et actions revue en conservant les thèmes clair et sombre ; contours et focus clavier plus lisibles.
- Badgeuse centrée sur le temps travaillé et les actions disponibles ; vue responsable avec recherche, états et corrections plus faciles à parcourir sur téléphone.
- Configuration des cycles structurée en étapes ouvertes, exemples explicites et aperçus hebdomadaires distinguant services de jour, nuits et repos.

Aucune migration de schéma n’était requise pour ce premier lot. Les critères ci-dessous restent le cadre de validation. Le script canonique fournit la preuve de livraison ; ce document seul ne prouve pas la release active.

## Extension groupes et planning visuel — 8 septembre

- Groupes nommés et versionnés par équipe, composition modifiable, archivage et historique des applications. Une application future crée en une transaction les affectations individuelles existantes, avec le jour initial et le poste choisis. Tout chevauchement ou membre hors périmètre bloque le lot entier. Les applications ne modifient pas le publié et ne notifient pas les salariés.
- Tableau de brouillon par personne et semaine, recherche, vue compacte, ajout et édition accessibles. Le déplacement conserve l’identifiant du service et passe par les mêmes contrôles serveur. Les heures et pauses peuvent être ajustées ponctuellement ; une couverture raccourcie ne satisfait plus un créneau complet.
- Reprise d’une période future entièrement publiée vers un nouveau brouillon, horaires conservés. L’empreinte du publié protège contre une modification concurrente. Simulation et publication restent deux étapes explicites.
- Suggestions de remplaçants à la demande, basées sur disponibilité, compétences, chevauchements, repos et charge ; aucun motif privé ni accord supposé. Limite technique explicite de 300 candidats, sans résultat silencieusement tronqué.
- File de journées à examiner : période de 1 à 31 jours, recherche, motifs, compteurs et pagination après filtres. Les sources sont lues par lots ; le prévu et son empreinte réutilisent le calcul partagé avec le détail pointage. Une validation actuelle retire la journée ; une source changée la remet en examen. Les services encore en cours sont distingués des sorties à vérifier.
- Initialisation des formulaires protégée : une saisie n’est autorisée qu’une fois les gestionnaires client prêts. La gate VPS a reproduit une première date perdue dans les réglages de cycle ; les tests sans JavaScript vérifient désormais l’état désactivé du rendu serveur, puis les parcours normaux vérifient la conservation des dates et de l’aperçu.

Migration additive `20260908165604_team_rotation_groups` : trois tables et une référence nullable sur les affectations existantes, sans réécriture des données métier. Les bases de tests restent locales ou éphémères sur le VPS. Les nouveaux parcours navigateur couvrent groupes, édition/reprise du publié et file de pointages sur ordinateur et téléphone. Vérifier les résultats de la gate canonique pour attester la livraison.

## Cadre et critères conservés

### 0 — cadrer les états et les règles d’affichage

Les états couvrent bureau, nuit, pause, absence prévue, sortie manquante à vérifier et changement d’équipe. Ils décrivent les sources disponibles ; aucun seuil de retard ou traitement salarial n’est inventé. Les décisions ouvertes ci-dessous concernent les extensions futures.

**Sortie attendue :** liste des états, sources et actions autorisées, avec exemples datés. Aucune maquette isolée d’un comportement réel.

### 1 — partie Badgeuse personnelle

Recomposer l’écran existant autour de **l’état courant**, de la dernière action et des boutons **Entrée / Pause / Reprise / Sortie**. Afficher équipe, date de service, horaire prévu, chronologie et durées de la journée. Garder l’accès à la correction justifiée et à sa réponse. Les durées en cours doivent être identifiées comme provisoires.

**Acceptation :** parcours complet sur ordinateur et téléphone ; confirmation de l’heure réellement enregistrée ; double clic/reprise réseau sans doublon ; action périmée expliquée ; nuit traversant minuit lisible ; aucune lecture du pointage d’un autre salarié sans droit.

### 2 — vue responsable « suivi d’équipe »

Compléter la synthèse existante avec états et filtres : en service, en pause, sorti, attendu, absence prévue, anomalies et corrections. Afficher la fraîcheur des données et donner accès à la journée concernée.

Chaque état doit avoir une source explicite : événement de pointage, planning ou absence confirmée. **Pas de pointage ne signifie pas absence certaine.** Garder distincts service futur, repos prévu et prévu inconnu.

**Acceptation :** compteurs égaux aux lignes autorisées ; périmètre d’équipe daté ; correction dépassée impossible à approuver ; historique conservé ; correction et validation de journée toujours distinctes.

### 3 — réglages et essai dans une équipe

Rendre lisibles activation optionnelle, fuseau, début de journée, tolérance et date d’application. Vérifier les cas bureau et cycles sur les mêmes services métier. Une révision doit préserver les sessions ouvertes et expliquer son effet futur.

**Acceptation :** salariés et responsable comprennent les états et savent traiter un oubli sur un cycle complet d’organisation. Choisir l’équipe et la période avec David avant activation ; corriger les écarts inexpliqués avant élargissement.

## Suite utile, après validation de ce lot

1. Essai accompagné sur une équipe choisie avec David : vérifier les habitudes réelles, les pauses, les nuits et la compréhension du prévu/réalisé avant tout changement de paramètres réels.
2. Simplifier le quotidien du responsable à partir des retours : traitement des oublis, arbitrage des remplacements et lecture des écarts, sans dupliquer les services existants.
3. Mesurer l’usage et les cas bloquants avant d’ajouter d’autres modules. Ne pas élargir vers paie, RH généraliste, matériel ou dépendance à Excel.

## Décisions encore ouvertes

- Seuils et vocabulaire : quand afficher « attendu », « manquant » ou « sortie à régulariser » ? La tolérance actuelle compare des durées ; ne pas la transformer implicitement en seuil de retard.
- Date de service et changement d’équipe : confirmer la présentation et les règles d’entrée pour les nuits et les personnes rattachées à plusieurs équipes.
- Pauses : confirmer le traitement attendu ; le calcul actuel déduit les pauses pointées. Ne pas inventer de règle de rémunération.
- Corrections : conserver la proposition salarié uniquement, ou permettre une proposition responsable ? Qui traite les propres corrections d’un responsable ? Garder l’interdiction d’auto-approbation.
- Éventuels rappels, extensions de visibilité et conservation de l’historique : définir le besoin avant tout élargissement. Actualisation actuelle : badgeuse personnelle toutes les 60 secondes et au retour dans la fenêtre, suspendue pendant une saisie de correction ou une réponse incertaine ; vue responsable à la demande avec date de lecture.

## Reprise et validation technique

Lire [AGENTS.md](../AGENTS.md), le [guide de développement](guide-developpement.md) et les guides Next embarqués pertinents. Vérifier la branche, l’état partagé et les versions avant édition :

```bash
git status --short
git log -5 --oneline
pnpm install --frozen-lockfile
```

Préparer une **base locale jetable `*_test`**, avec données synthétiques. Renseigner `TEMPO_TEST_DATABASE_URL` pour cette base et `TEMPO_TEST_BASE_URL` pour un port HTTP loopback libre. Ne jamais utiliser les environnements visibles de l’équipe pour ces commandes :

```bash
: "${TEMPO_TEST_DATABASE_URL:?base locale jetable requise}"
TEMPO_ENV=dev DATABASE_URL="$TEMPO_TEST_DATABASE_URL" pnpm db:deploy
TEMPO_ENV=dev DATABASE_URL="$TEMPO_TEST_DATABASE_URL" pnpm test
pnpm lint
pnpm typecheck
pnpm build
: "${TEMPO_TEST_BASE_URL:?serveur local sur port libre requis}"
E2E_DATABASE_URL="$TEMPO_TEST_DATABASE_URL" E2E_BASE_URL="$TEMPO_TEST_BASE_URL" \
  pnpm exec playwright test --grep @release
```

La configuration Playwright **seede sa base**. Compléter les tests du parcours Badgeuse ; conserver les régressions de concurrence, droits, nuits, jours fériés, absences, corrections et sources modifiées. Vérifier aussi planning, échanges, relais et soldes. Le parcours navigateur local ne remplace pas la gate de l’artefact de release.

## Production et livraison

La BDD PROD contient les vraies données à jour de l’équipe : **aucun seed/reset, aucune copie sur le Mac, aucune invitation réelle pour tester**. Préserver pointages bruts, corrections, historiques et paramètres ; aucune migration destructive de confort.

Pour livrer ce lot une fois les contrôles passés, suivre [deployment.md](deployment.md) et [maintenance.md](maintenance.md). Vérifier sauvegarde et restauration isolée, puis préparer le retour arrière. Depuis un commit revu sur `main` propre, la commande canonique est :

```bash
bash scripts/deploy-from-mac.sh
```

Ce script pousse et vérifie GitHub puis déploie. Après exécution, contrôler commit actif, santé, séparation des environnements et données conservées. Distinguer dans le compte rendu : **appliqué localement, testé, poussé, déployé**. Ne pas lancer cette commande pour la simple lecture de ce plan.


## Lot du 9 septembre 2026 — configuration des fonctionnalités

Demande de David : améliorer globalement Tempo et choisir chaque fonctionnalité,
avec réglage simple dans l’administration et par équipe. L’intitulé visible devient
« Suivi d’équipe » ; `/equipe-maintenant` reste compatible.

- Configuration additive, 22 choix regroupés, héritage d’équipe et plafond entreprise.
- Profils avec aperçu et sauvegarde explicite ; aucune application automatique.
- Gardes serveur pour nouvelles intentions ; actions terminales et historiques conservés.
- Navigation, raccourcis, accueil et parcours métier adaptés aux fonctions disponibles.
- Paramètres datés de pointage/cycles distincts des activations ; aucun connecteur matériel.
- Migration sans reprise de données : l’absence de configuration conserve les réglages historiques.

Pour les reprises, lire [fonctionnalites.md](fonctionnalites.md), les tests
`feature-configuration` et `feature-module-workflows`. Vérifier la release active
et les preuves de livraison dans la note KBZA du lot avant toute nouvelle opération.

### Finalisation du 12 septembre 2026

Le formulaire conserve la version confirmée après sauvegarde et permet plusieurs
modifications successives sans quitter la page. Les filtres et le choix du
périmètre possèdent des libellés associés explicitement. Le parcours navigateur
couvre profil avec aperçu, double enregistrement, héritage, arrêt du pointage
avec présence ouverte, conservation des règles datées et thèmes clair/sombre.

Le lot est prêt à être livré par le script canonique après validation. La note
KBZA de livraison fait foi pour le commit publié, la release effectivement active,
les contrôles exécutés sur le VPS et la sauvegarde restaurée avant migration.
L'essai réel et les paramètres d'une équipe restent à décider avec David ; une
livraison ne les active pas automatiquement.
