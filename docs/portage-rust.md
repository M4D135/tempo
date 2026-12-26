# Portage de Tempo en Rust

La référence de départ est `07afb3b`. La branche permet de faire fonctionner
le moteur de congés en Rust dans les parcours existants. L’application complète
utilise encore Next.js, TypeScript, Prisma et PostgreSQL.

## Compiler et vérifier

À la racine du dépôt, avec Rust 1.96.1, Node 22 ou 24 et pnpm 11.10.

```sh
rustup target add wasm32-unknown-unknown
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --check
pnpm install --frozen-lockfile
pnpm rust:build
pnpm test tests/unit/duration.test.ts tests/unit/balance.test.ts tests/unit/workflow.test.ts tests/unit/coverage.test.ts
pnpm typecheck
pnpm lint
pnpm build
```

`cargo test` utilise le code Rust natif, sans serveur ni base. Le serveur
appelle ces mêmes fonctions via WebAssembly. `pnpm dev`, `pnpm build`,
`pnpm db:seed`, `pnpm test`, `pnpm test:watch` et `pnpm test:e2e` recompilent
le module au démarrage. Si le
code Rust change pendant le développement, relancer la commande. Avant un
appel direct à `tsx` ou à `vitest`, exécuter `pnpm rust:build`.

Le module produit dans `src/generated/tempo.wasm` est local et reproductible
depuis le code source et `Cargo.lock`. Son absence fait échouer le chargement.
Le serveur doit être lancé à la racine de l’application. Le Dockerfile Linux
construit le module dans une étape dédiée. Une construction hors conteneur,
y compris avec les scripts VPS, nécessite aussi la chaîne Rust et la cible
WebAssembly sur la machine de construction.

## Limites de ce lot

Le code métier natif vit dans [rust/](../rust/). Les modules de
[src/server/domain/](../src/server/domain/) conservent leurs signatures,
leurs classes d’erreurs et leurs formats de retour. Le pont
[tempo.ts](../src/server/tempo.ts) fait un appel synchrone en mémoire.
Les calculs fonctionnent sans réseau, sans accès à PostgreSQL et sans
horloge implicite. Aucune donnée n’est envoyée à un service de calcul.

| Domaine | Code exécuté en Rust |
| --- | --- |
| Durées et calendrier | Demi-journées, horaires partiels, jours fériés, catalogue et synchronisation des 13 zones françaises |
| Soldes | Signe, granularité, cumul du grand livre, disponibilité, projection, acquisition mensuelle et rattrapage, clôture, report, expiration, remboursement de dette |
| Ajustements et droits | Normalisation des demandes et décisions, refus des doubles crédits, fractionnement et report maladie |
| Demandes | Transitions, annulation, raccourcissement, départ, approbation directe et durée des blocs consécutifs |
| Aide au planning | Dates alternatives, chevauchements, disponibilité et confirmation des relais |
| Validations et couverture | Chaîne des approbateurs, délégations, seuils par demi-journée, compétences, périodes sensibles et regroupement des alertes |

La variante générique de fusion qui accepte une fonction JavaScript de
l’appelant reste en TypeScript. Les règles de validité des compétences
utilisées par le navigateur et les autres écrans ont toujours leur propre
implémentation. Les tests historiques de Tempo restent en place.

## Serveur natif en cours de portage

Le binaire `tempo` compile avec Cargo seul. Il utilise Axum, SQLx et Maud
pour les réponses HTTP et les pages HTML. Les tests exercent le même routeur
en mémoire. Le serveur ne se lance ni pendant la compilation ni pendant les
tests. La pile historique reste la référence pour les parcours en attente.

`cargo build --locked --bin tempo` embarque les migrations SQL du dépôt.
La commande explicite `tempo migrate` applique les migrations manquantes
à la base configurée et inscrit leurs sommes SHA-256 dans le journal Prisma.
Elle refuse un historique modifié, inconnu ou incomplet. Elle n’est jamais
exécutée automatiquement au démarrage. Sur une installation existante, tester
d’abord la reprise sur une copie avec le journal de l’installation.

Sur une base vierge, `tempo arm-setup <identifiant-organisation>` accepte
l’empreinte SHA-256 du code sur l’entrée standard. Cette commande locale
active `/premiere-installation`. Elle ne crée aucun compte. L’assistant
vérifie le code sous verrou et crée une seule organisation avec un compte
d’administration ordinaire, les profils d’accès et le calendrier. Après
l’installation, l’assistant se ferme et ne peut plus être réarmé.

Les tests d’intégration attendent une base jetable déjà
migrée, nommée `tempo_rust_test`, sur un port local dédié de `127.0.0.1`.
Ils ajoutent des données fictives. Sur la base encore vierge, exécuter
`cargo test --locked --test first_run -- --ignored`, puis
`cargo test --locked --test http -- --ignored --test-threads=1` dans cet
environnement, puis détruire la base de test. Les autres tests Rust se
lancent avec `cargo test --locked` sans configuration de base.

Les lectures natives disponibles couvrent les sondes, le profil, les
compteurs, les soldes et la liste personnelle des demandes. Le serveur
permet la création de brouillons via le formulaire `/poser` et via
`POST /api/v1/leave-requests`. La transaction relit les droits, la règle
d’équipe, les horaires et le calendrier. Elle enregistre aussi l’événement
de création. La consultation du détail sur la page et dans l’API limite
la diffusion du motif privé. Une lecture par un tiers habilité produit une
trace par jour, même en cas de lectures simultanées. La modification et la
réouverture depuis la page contrôlent la version du brouillon. Une modification
de la passation invalide la confirmation et avertit le relais dans la même
transaction. Les textes hérités lors d’un départ restent protégés.

Le point d’entrée `POST /api/v1/leave-requests/{id}/actions` gère les huit
actions de soumission, de décision et d’annulation. Leurs transactions
sérialisables réunissent les étapes de validation, les écritures de solde,
les événements, les notifications et les références d’envoi de courriels.
La pré-validation recalcule la durée, la couverture et le solde. Les tests
vérifient le double clic, la délégation, la pré-validation à deux niveaux,
les modifications de calendrier et les restitutions sur exercices clos.
Les écrans `/validations` et `/validations/{id}` permettent le traitement
des demandes de congés et des annulations. Les demandes de raccourcissement et
les propositions d’ajustement de solde disposent aussi de formulaires
et d’un traitement transactionnel. Le rejeu d’une approbation concurrente
ne crée qu’un seul crédit.

Les routes de simulation de couverture, de validations et d’export CSV
(demandes, soldes, provision et audit) utilisent les droits effectifs du
compte. Les tests contrôlent la portée par organisation et la confidentialité.
Les calculs de rapprochement Excel et de sérialisation CSV ont été comparés
sur 525 cas. Le recueil des messages, le catalogue familial, les horaires,
les types de congés, les règles et les soldes initiaux concordent avec les
valeurs historiques. Les opérations sur les classeurs restent à raccorder.

La page `/admin/periode-conges` expose la période commune, les taux
et le rattrapage des acquisitions. La commande explicite `tempo accrual`
traite le mois courant dans le fuseau de chaque organisation. Les tests
vérifient le verrouillage après création des comptes, la concurrence,
la prise en compte d’un taux supprimé et le refus d’un aperçu obsolète.
La page `/admin/cloture` propose un aperçu puis une confirmation.
Le serveur conserve les plafonds de report, protège les traitements actifs
et reprend les clôtures abandonnées. Les tests suivent les soldes sur les
deux exercices et vérifient le rejeu, les dettes et les expirations.

La page `/equipe/absences` permet au responsable de vérifier puis
d’enregistrer une absence. Les droits de consultation des soldes, de
saisie et de pré-validation sont distincts. Chaque validation relit le
périmètre sur les dates de l’absence. Le détail propose l’annulation
motivée lorsque les droits le permettent. Les tests incluent les
demi-journées, la concurrence et les absences sans débit.

Le suivi des passations passe par le détail de la demande et par `/relais`.
Les tests vérifient la sollicitation explicite, le refus, la mise à jour des
étapes en cours, la protection des motifs privés et l’invalidation après
modification du contenu confirmé.

Le serveur gère la connexion locale, la révocation de session, le renouvellement du
mot de passe provisoire, les notifications et la messagerie. Les contrôles
d’accès relisent le compte, les rôles et les surcharges de son organisation.
L’autorité d’identité accepte huit opérations sous `/api/internal/identity`.
Les mutations exigent une habilitation distincte, verrouillent le compte et
son identité et mettent à jour les deux empreintes dans la même transaction.
Le client ne lit que l’authentification et l’état. Le mode partagé refuse les
connexions locales de secours, sauf pour le compte d’administration de
développement configuré à cet effet. Les tests exercent les deux routeurs en
mémoire, la révocation, la migration sur preuve et la création d’un compte
employé si le nom court de l’organisation d’origine concorde.
La communication avec une autorité en réseau et le SSO restent à valider.

Les modules Rust de pointage, de présence, de temps de travail, de périodes,
de rattachement, de génération et de simulation des plannings ont des tests
natifs. Les tests couvrent aussi les échanges, les remplacements, les
rotations, la charge relative, les événements récurrents et les changements
d’heure. Les règles de repos, de risque, de recharge, de relance et de suivi
des minuteurs disposent également de tests. Les scénarios comparés au moteur
historique couvrent 420 cas de temps de travail et 350 cas de repos. Les fenêtres du calendrier ont été comparées sur 720 scénarios. Le catalogue scolaire a été vérifié sur 64 combinaisons de zone et de date.
Les parcours historiques qui les consomment restent à raccorder et à comparer.

Le suivi des tâches et les réglages de conservation sont accessibles depuis
`/admin`. La simulation `tempo retention --dry-run` ne modifie aucune ligne.
La commande `tempo retention` applique les politiques de toutes les organisations
et les délais globaux. Une purge manuelle depuis l’interface exige le droit
`retention.manage` et la confirmation explicite pour sa seule organisation.

`tempo reminders` traite les décisions en attente, les absences du lendemain,
les événements d’équipe, les calendriers et les droits du prochain exercice.
`tempo notify-job-failure <unité>` enregistre une alerte interne par unité
et par heure. Seuls les administrateurs de la plateforme peuvent voir le
suivi global et les minuteurs. Leur commande exige Linux en production avec
`TEMPO_JOB_CONTROL=systemd`. Les tests sur Mac exercent le refus, la
confirmation et la validation des paramètres, sans agir sur systemd.

Le pointage web passe par `/pointage`, ses bilans par `/pointage/bilan` et les
règles datées par `/admin/badgeuses`. Les journées déjà validées conservent
le format historique des empreintes. La comparaison avec 288 jeux de sources
de la version de référence a donné 288 résultats identiques. Sept exemples
sont conservés dans les tests Rust. Le détail, les bilans et la vue d’équipe
partagent le calcul des heures attendues et de la validité des approbations.
Les lectures d’équipe regroupent les sources par période avant le calcul.

Les essais sur base jetable vérifient la reprise d’une entrée, la clôture
d’une journée après archivage de l’équipe, l’isolation des corrections, le
retrait, l’approbation concurrente, la déduction d’une demi-journée de congé
contenant une pause ainsi que les totaux sur plusieurs pages.

Le serveur traite les préférences et vérifie l’accès aux équipes à la date
de la vue demandée. Les neuf guides sont des ressources JSON dans
`docs/centre`. Le serveur contrôle les autorisations avant de rendre les
pages, les données et les captures. L’exemple de connexion du guide de
maintenance utilise un emplacement générique pour le compte.

Sur le profil natif, la date de naissance n’est jamais enregistrée dans
l’audit. Les notifications, les avatars et les délégations sont modifiables.
La gestion des avatars utilise le stockage historique `UPLOADS_DIR` (par
défaut `var/uploads`) et des ouvertures relatives sans suivi de liens sous
Linux et macOS. Les droits de modification d’une équipe sont relus dans
la transaction. Deux délégations simultanées du même utilisateur ne peuvent
pas se chevaucher. La date de fin est incluse dans le fuseau du délégant.

La vue `/equipe-maintenant` croise les sessions, les corrections et les
services publiés. Le serveur lit le dernier pointage par personne, même si
la journée est ancienne. La vue se rafraîchit chaque minute.

Le traitement `tempo email-outbox` est une commande explicite. Seul ce
traitement peut émettre les courriels mis en attente. Il exige TLS ou
STARTTLS et utilise des réservations de cinq minutes. Il relit les droits,
les préférences et la version des demandes. Un incident après acceptation
SMTP peut provoquer un doublon avec le même Message-ID. La page
`/admin/notifications` ne montre que des compteurs et des codes traduits.
Les tests utilisent une livraison simulée en mémoire, sans réseau SMTP.

La pré-validation par lien exige la confirmation par POST. Les liens ne
sont valides que dans leur environnement d’origine. La clé de signature
doit avoir au moins 32 octets en staging et en production. En développement,
à défaut de configuration, elle est aléatoire et reste en mémoire pour
la durée du processus.

Les exports de pointage et de données personnelles, les suggestions lors
de la préparation d’une demande, le catalogue des jours fériés, les droits
et l’ordre des départs utilisent le serveur Rust. La publication d’un ordre
de départ vérifie de nouveau le rattachement des participants. Les tests
vérifient également la notification, l’archivage et l’export personnel.

Les commandes `tempo attendance-reminders` et `tempo sync-school-holidays`
traitent respectivement les rappels de pointage et les vacances scolaires.
Les paramètres de fonctionnalités se gèrent dans `/admin/fonctionnalites`.

Le serveur produit les classeurs Sauge et le modèle d’import d’utilisateurs.
Les cellules contenant des noms sont du texte, y compris si un nom commence
par un signe égal. La vue `/calendrier/export` permet de préparer les documents
PDF et PNG. Une police sans sérif est nécessaire sur le serveur, par exemple
DejaVu Sans. Le PDF incorpore les pages en images. Les données et la portée
des droits sont vérifiées avant de remettre le fichier et de tracer le retrait.
Les instantanés au format JSON restent disponibles sur
`/api/v1/exports/calendrier-visuel`.

La page `/admin/sso` et les deux routes de connexion OpenID Connect
conservent le format des réglages et du cookie temporaire. Le test utilise un
fournisseur en mémoire avec clé éphémère, vérification PKCE et rotation JWKS.
Les paramètres d’environnement ne s’appliquent qu’à une installation avec une
seule organisation. Le serveur refuse une session OIDC sans preuve de version
en mode d’identité partagée. Dans ce mode, utiliser la connexion à l’autorité.
Le test avec un fournisseur externe reste à effectuer.

## Suite du portage

1. Terminer les règles partagées avec le navigateur, les périodes comptables,
   le pointage, les cycles, le planning et les échanges de poste.
2. Porter les services et l’accès PostgreSQL en conservant les migrations SQL,
   la portée par organisation, les transactions, les écritures immuables,
   les verrous de version, l’audit et les notifications idempotentes.
3. Remplacer les routes, les tâches planifiées et l’identité. Vérifier les
   permissions, les contrats d’API, les exports et le SSO sur des données de test.
4. Porter l’interface et la livraison, puis retirer le pont, Node et Prisma
   après comparaison des parcours de bout en bout avec la référence.

Aucune modification de schéma n’est nécessaire pour ce lot. Pour revenir
à l’application de référence, utiliser la révision de départ et ses dépendances.
