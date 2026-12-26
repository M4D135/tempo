# Sécurité

## Modèle de menace (synthèse)

Application interne exposée sur Internet derrière TLS. Menaces couvertes : accès non
authentifié, élévation de privilèges, accès horizontal (IDOR), falsification de solde,
injection (SQL/XSS/CSV), vol de session, fuite d'informations sensibles (motifs privés).
Hors périmètre v1 : MFA, SSO (architecture prête, adaptateur OIDC à brancher), antivirus
sur pièces jointes (pas de pièces jointes en v1).

## Authentification et sessions

- Mots de passe bcrypt (coût 12) ; comparaison systématique à hash constant pour ne pas
  révéler l'existence d'un compte ; message d'erreur unique.
- Sessions en base : token aléatoire 256 bits, seul son **hash SHA-256** est stocké.
  Cookie `HttpOnly`, `SameSite=Lax`, `Secure` en production, expiration configurable
  (`SESSION_TTL_HOURS`, 7 jours par défaut).
- Désactivation d'un compte ⇒ suppression immédiate de toutes ses sessions.
- Changement de mot de passe ⇒ invalidation des autres sessions.
- Un mot de passe provisoire place le compte en `mustChangePassword` : seul le flux
  de changement de mot de passe reste accessible tant qu’il n’a pas été remplacé.
- Rate limiting en mémoire sur le login et la demande de compte publique.
- **Première installation** (`/premiere-installation`) : seule création de
  compte sans session. Elle n'existe que si l'installateur a posé sa porte en
  base (ligne `FirstRunSetup`) **et** que la base ne contient ni organisation ni
  compte ; sans cette ligne, la page est introuvable. Elle exige le code
  d'installation remis par l'installateur, dont seule l'empreinte SHA-256 est
  stockée, comparée à temps constant, sous limitation de débit (dix essais par
  quart d'heure et par adresse, pour 31⁸ codes). Le lien affiché par
  l'installateur porte ce code après le `#` : cette partie de l'adresse n'est
  ni envoyée au serveur ni journalisée, et la page la retire de la barre
  d'adresse dès son ouverture. Organisation, administrateur et fermeture de la
  porte sont écrits dans une même transaction sérialisable. Le compte créé
  n'est pas super-administrateur.

## Autorisation

- Vérifiée **côté serveur** dans chaque service, action et route API — jamais confiée à l'UI.
- Chaque lecture et mutation client est bornée à l’organisation authentifiée. Un
  administrateur client n’est jamais promu implicitement en administrateur plateforme.
- Rôles ACL cumulables : Collaborateur, Administration, Manager et Auditeur
  (lecture seule). Administration porte les droits globaux de l’application ;
  Manager porte les droits liés à l’encadrement. Aucun des deux n’implique l’autre.
- Anti-IDOR : `canViewRequest` contrôle propriétaire / approbateur assigné / manager /
  admin-auditeur avant tout accès à une demande (testé par e2e).
- Un approbateur ne décide que des étapes qui lui sont assignées ; une intervention
  d'administrateur sur l'étape d'un autre est possible mais tracée comme telle.
- Auto-approbation impossible (imposé par le moteur de workflow ET revérifié à la décision).

## Validation des entrées

- Zod à toutes les frontières (actions serveur, routes API) : formats, longueurs max,
  enums. Dates civiles validées par un parseur strict.
- SQLx exécute les requêtes SQL avec des paramètres liés pour les valeurs fournies par les utilisateurs.
- React échappe le rendu ; aucun HTML injecté (`dangerouslySetInnerHTML` limité au
  script de thème statique).
- Exports CSV : neutralisation OWASP des débuts de formule (`=`, `+`, `-`, `@`).
- Chargement de données métier : aucune page, route API, action ni script produit
  d’import n’est livré. La permission historique a été retirée du catalogue ACL
  et des rôles stockés par migration. Un export ne peut donc pas être réinjecté
  depuis l’interface pour modifier les données.
- Avatars importés : signature binaire vérifiée (PNG/JPEG/WebP), 1 Mo max, nom de
  stockage aléatoire, service authentifié avec `Content-Disposition: inline` + `nosniff`.

## Journaux

- Logs applicatifs structurés (pino) avec redaction : jamais de mot de passe, token,
  motif privé.
- `AuditEvent` immuable pour chaque action significative (connexion, soumission,
  décisions, ajustements, exports, administration) — sans données médicales.
- L'adresse IP brute n'est pas stockée.

## Recommandations de production

- TLS via le reverse proxy (Caddy). Les en-têtes de sécurité du vhost
  viennent du bloc partagé `security_headers` de Caddy, hors dépôt : vérifier
  sur le serveur qu'il envoie bien HSTS, nosniff et Referrer-Policy.
  L'application pose elle-même la CSP (dont frame-ancestors) et nosniff.
- `TEMPO_ENV` et le nom de base sont vérifiés ensemble. Le seed, les migrations
  de développement, le reset, les benchmarks et les tests destructifs refusent
  `tempo_prod` et tout hôte non local. Playwright exige une base explicite et
  refuse de piloter une URL non loopback ; les fixtures utilisent uniquement
  `DEV_SEED_PASSWORD`.
- Révocation de session : il n'existe pas de secret global à faire tourner (les
  jetons sont opaques et hachés en base). Pour couper les accès d'une personne,
  la désactiver (`rust/web/users.rs` supprime ses sessions) ou lui faire changer
  son mot de passe (idem) ; `SESSION_TTL_HOURS` borne la durée de vie.
- Sauvegardes `pg_dump` quotidiennes locales avec SHA-256 ; restauration isolée
  testée chaque semaine. La copie chiffrée hors site reste à mettre en place :
  ne pas considérer le VPS comme un domaine de panne suffisant.
- Rotation des mots de passe provisoires à la première connexion : l’administrateur
  choisit le secret, le transmet par un canal sûr, toutes les sessions existantes sont
  révoquées et Tempo force le changement avant toute autre action.
- `TEMPO_PLATFORM_ADMIN_EMAIL` doit désigner le seul compte fondateur. Après reprise
  d’une base historique, lancer `tempo normalize-platform-admin` puis contrôler
  qu’un seul `User.isSuperAdmin` subsiste.

## Mises à jour de sécurité (août 2026)

- **Surcharges individuelles** : `user.permission_override` journalisé avec
  avant/après ; refus prioritaire sur les rôles ; impossible sur le compte
  fondateur (bypass de toute façon).
- **Cessions d'équipe** : garde concurrente en base (`updateMany`
  conditionnel), notifications idempotentes (`sourceKey`), audit complet ;
  une équipe d'autrui n'est jamais prenable.
- **SSO OIDC** : PKCE S256, état HMAC expiré à temps constant, nonce,
  signature JWKS RS256/ES256 (algos faibles rejetés), émetteur borné (gabarit
  `{tenantid}` résolu par le `tid` du jeton), audience stricte, dérive
  d'horloge bornée, `email_verified` exigé quand publié. Voir
  `audit-securite-2026-08.md` (A2) pour le risque résiduel d'appariement.
- **Modules** : la messagerie coupée refuse l'envoi côté serveur (pas
  seulement l'UI) ; les pages redirigent ; les compteurs de non-lus ne
  fuient pas via la navigation.
- **Décorations** : aucune donnée nouvelle exposée ; anniversaires limités
  aux prénoms opt-in, sans âge ni date ; animations coupées selon
  `prefers-reduced-motion`.
