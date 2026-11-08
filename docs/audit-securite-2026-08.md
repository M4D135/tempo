# Audit de sécurité — Tempo, août 2026

Audit interne à blanc, mené sur le code des phases 1 et 2 (commits jusqu'à
la livraison du présent dossier). Méthode : revue manuelle des surfaces
d'entrée (actions serveur, routes API, composants serveur), traçage des
flux de confiance, vérification des invariants multi-tenant sur chaque
nouvelle requête, et confrontation au modèle de menaces de `security.md`.

## 1. Périmètre et hors périmètre

**Dans le périmètre** : application Next.js (actions serveur, pages serveur,
API `/api/v1` et `/api/auth/oidc`), moteur ACL et surcharges, système
managers↔équipes, modules optionnels, bandeau LED, décorations, SSO OIDC,
schéma Prisma et migrations, délai d'exploitation (install.sh, timers,
sauvegardes).

**Hors périmètre** : serveur hôte (durcissement VPS, Caddy global — couvert
par la doc d'infra), fournisseur SSO lui-même, navigateurs des utilisateurs.

## 2. Constats positifs (contrôles vérifiés)

1. **Frontière multi-tenant systématique.** Chaque nouvelle requête filtre
   par `organizationId` avant tout accès ; les identifiants fournis par le
   client ne définissent jamais le tenant (`canViewRequest`,
   `requireManageableTeam`, `listMyTeams`, cessions, vacances scolaires,
   surcharges). Vérifié requête par requête.
2. **Autorisation serveur seule.** L'UI masque, le serveur décide
   (`requirePermission` / `requireAnyPermission` / `requireAllPermissions`
   sur chaque mutation). Aucune action serveur nouvelle ne fait foi d'un
   état envoyé par le navigateur.
3. **ACL par compte : refus l'emporte.** Les surcharges ALLOW/DENY
   s'appliquent après la résolution des rôles, une seule surcharge par
   (compte, permission) — pas de contradiction possible ; clés hors
   catalogue ignorées ; `isSuperAdmin` documenté comme bypass total.
   Effet à la requête suivante (pas de fenêtre de session stale).
4. **SSO OIDC : vérifications complètes.** PKCE S256, état signé HMAC avec
   expiration et comparaison à temps constant, nonce vérifié, signature
   JWKS (RS256/ES256 uniquement, `none`/HS256 rejetés), émetteur (gabarit
   Entra `{tenantid}` borné au `tid` du jeton), audience, fenêtre
   temporelle avec dérive bornée. Appariement par email **avec** exigence
   `email_verified` quand le fournisseur le publie. Échecs redirigés vers
   `/login` avec messages génériques — pas de fuite d'état interne.
5. **Cessions d'équipe : garde concurrente.** L'acceptation ne passe que si
   le cédant est toujours responsable (`updateMany` conditionnel) ; les
   propositions concurrentes expirent explicitement ; les équipes d'autrui
   ne sont jamais prenable directement.
6. **Modules fail-closed.** Messagerie : garde serveur à l'envoi + pages
   redirigées + navigation conditionnelle. Messages du jour : interrupteur
   tenant vérifié à la lecture. Vacances scolaires : zone null = rien.
7. **Grand livre intact.** Aucune nouveauté ne contourne `postTransaction` /
   `nextStatus` ; les cessions et décorations ne touchent pas aux comptes.
8. **Journalisation.** Toutes les nouvelles mutations écrivent un
   `AuditEvent` (surcharges, cessions, modules, zone scolaire, LED via
   config). Connexions SSO auditées `auth.login_oidc` avec `subject`.
9. **Secrets.** Mots de passe base en fichiers 600 hors git ; variables SSO
   absentes du dépôt (`.env.example` documente sans valeurs) ; tokens de
   session hachés SHA-256 en base (jamais stockés en clair).
10. **Captures de la vitrine.** Le script refuse toute URL non locale et ne
    tourne que sur une base fictive reseedée — aucun risque d'export de
    données réelles via les captures.

## 3. Constats et risques

| # | Sévérité | Constat | Traitement / recommandation |
|---|---|---|---|
| A1 | **Moyenne** | Rate limiting en mémoire, mono-processus : un redémarrage vide les compteurs, et deux processus (prod/dev) comptent séparément. | Accepté à cette échelle (23 comptes). Passer à un store partagé (Postgres) si montée en charge ou multi-instances. |
| A2 | **Moyenne** | Appariement SSO par email : un fournisseur qui n'exige pas la vérification d'email permettrait la prise d'un compte local. | Contrôle partiel : `email_verified=false` rejeté quand le claim existe. Recommandation : n'activer le SSO qu'avec un fournisseur vérifiant les emails (Entra/Google le font), documenté ; à terme, lier `oidc_sub` en colonne dédiée. |
| A3 | **Basse** | Pas de second facteur local (2FA) ; les administrateurs dépendent d'un mot de passe + éventuel SSO. | Recommandation : généraliser le SSO aux comptes admin ; étudier TOTP en phase 3. |
| A4 | **Basse** | Notifications par email absentes : les rappels restent internes. Un compte inactif peut rater une action attendue. | Choix produit v1 ; brancher un expéditeur (SMTP) avec opt-in par utilisateur le jour voulu. |
| A5 | **Basse** | Sauvegardes sur le même VPS que le service (rétention 30 j). | Recommandation : réplication externe chiffrée (rsync vers un autre pair de la flotte ou stockage objet). |
| A6 | **Info** | `refresh-dev-from-prod.sh` copie la base prod vers dev : risque d'exposition de données réelles sur l'instance dev (protégée par cookie de routage mais même domaine). | Le script sanitarise — à re-vérifier avant chaque usage ; alternative : ne jamais rafraîchir, reseeder fictif. |
| A7 | **Info** | Décorations saisonnières et anniversaires exposent des prénoms aux co-équippiers. | Opt-in `birthdayVisible` respecté, jamais d'âge ni de date : conforme RGPD par conception, rappelé dans le guide. |
| A8 | **Info** | Le laboratoire d'ambiances est accessible à tout détenteur des droits MOTD : il ne persiste rien (lecture seule), aucune donnée réelle n'y circule. | RAS. |

## 4. Tests de l'audit (exigés avant livraison)

Chaque point positif adossé à des tests automatisés (`pnpm test`, 500+
tests) : résolution ACL et refus prioritaire (`acl-user-overrides`),
périmètres MOTD et cessions (`daily-messages-service`,
`team-assignment`), interrupteurs modules (`messaging-module-switch`,
`daily-message-feature-switch`), jetons OIDC (signature falsifiée, nonce,
audience, échéance), normalisation LED et garde de contraste. Doctrine
maison respectée : tout test de non-régression a été **vu échouer** sur le
code d'avant.

## 5. Conclusion

Aucune voie d'escalade de privilèges ni de fuite inter-organisation trouvée.
Les deux risques moyens (A1, A2) sont documentés avec leurs garde-fous
existants et leurs conditions de re-révision (montée en charge, changement
de fournisseur SSO). Recommandation d'ensemble : maintenir la doctrine —
fail-closed, autorisation serveur, audit systématique — et rejouer cet
audit à chaque évolution du périmètre d'authentification.
