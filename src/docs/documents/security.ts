import type { DocDocument } from '../types';

export const securityDocument: DocDocument = {
  slug: 'security',
  label: 'Sécurité',
  audience: 'Développeurs, RSSI',
  summary: 'Modèle de menaces, contrôles en place, limites assumées.',
  sections: [
    {
      id: 'menaces',
      title: 'Modèle de menace (synthèse)',
      blocks: [
        { kind: 'p', text: 'Application interne exposée sur Internet derrière TLS. Menaces couvertes : accès non authentifié, élévation de privilèges, accès horizontal (IDOR), falsification de solde, injection (SQL/XSS/CSV), vol de session, rejeu d’authentification fédérée, fuite d’informations sensibles (motifs privés, anniversaires). Hors périmètre actuel : second facteur local, antivirus sur pièces jointes (aucune pièce jointe n’existe).' },
      ],
    },
    {
      id: 'auth',
      title: 'Authentification et sessions',
      blocks: [
        { kind: 'list', items: [
          'Mots de passe bcrypt (coût douze) ; comparaison systématique à hash constant pour ne pas révéler l’existence d’un compte ; message d’erreur unique.',
          'Sessions en base : token aléatoire de deux cent cinquante-six bits, seul son **hash** est stocké. Cookie `HttpOnly`, `SameSite=Lax`, `Secure` en production, expiration configurable.',
          'Désactivation d’un compte ⇒ suppression immédiate de toutes ses sessions ; changement de mot de passe ⇒ invalidation des autres sessions.',
          'Un mot de passe provisoire verrouille le compte sur le seul flux de changement de mot de passe, jusqu’au remplacement.',
          'Limitation de débit en mémoire sur la connexion et la demande de compte publique ; la demande publique répond identiquement que l’email existe ou non (anti-énumération).',
          '**Première installation** (`/premiere-installation`) : seule création de compte sans session. Elle n’existe que si l’installateur a posé sa porte en base (ligne `FirstRunSetup`) **et** que la base ne contient ni organisation ni compte ; sans cette ligne, la page est introuvable. Elle exige le code d’installation remis par l’installateur, dont seule l’empreinte SHA-256 est stockée, comparée à temps constant, sous limitation de débit (dix essais par quart d’heure et par adresse, pour 31⁸ codes). Le lien affiché par l’installateur porte ce code après le `#` : cette partie de l’adresse n’est ni envoyée au serveur ni journalisée, et la page la retire de la barre d’adresse dès son ouverture. Organisation, administrateur et fermeture de la porte sont écrits dans une même transaction sérialisable : une seule création possible, y compris sous concurrence. Le compte créé administre l’organisation sans être super-administrateur.',
          '**SSO OIDC** : code d’autorisation + PKCE obligatoire, état signé expiré comparé à temps constant, nonce anti-rejeu, jeton vérifié (signature JWKS RS256/ES256 uniquement, émetteur — gabarit de tenant résolu et borné —, audience, fenêtre temporelle). Appariement par adresse email, vérification exigée quand le fournisseur publie le statut. Échecs silencieux vers la connexion, messages génériques.',
        ] },
      ],
    },
    {
      id: 'autorisation',
      title: 'Autorisation',
      blocks: [
        { kind: 'list', items: [
          'Vérifiée **côté serveur** dans chaque service, action et route API — jamais confiée à l’interface.',
          'Chaque lecture et mutation est bornée à l’organisation authentifiée ; un administrateur d’organisation n’est jamais promu implicitement en compte plateforme.',
          '**Surcharges individuelles** : une seule par (compte, permission) — pas de contradiction possible ; refus prioritaire ; clés hors catalogue ignorées ; effet à la requête suivante ; avant/après journalisé.',
          '**Responsabilités d’équipe** : prise d’orpheline atomique, cessions sous garde concurrente en base, notifications idempotentes — une équipe d’autrui n’est jamais prenable directement.',
          'Anti-IDOR : contrôle propriétaire / approbateur assigné / manager de la période / administration avant tout accès à une demande (testé de bout en bout).',
          'Auto-approbation impossible (structurellement et revérifié à la décision) ; une intervention d’administrateur sur l’étape d’un autre est possible mais tracée comme telle.',
          '**Flux ICS par jeton** : périmètre recalculé à chaque requête sur les droits courants — une rétrogradation réduit immédiatement le flux ; jetons révocables, hash stocké, compteur d’usage.',
        ] },
      ],
    },
    {
      id: 'entrees',
      title: 'Validation des entrées',
      blocks: [
        { kind: 'list', items: [
          'Schémas stricts à toutes les frontières (actions serveur, routes API) : formats, longueurs, énumérations ; dates civiles validées par un parseur strict.',
          'Requêtes paramétrées systématiques ; React échappe le rendu ; aucun HTML injecté (le thème statique est la seule exception, contrôlée).',
          'Exports CSV : neutralisation des débuts de formule ; journalisation.',
          '**Aucune importation de données métier exposée** : pas de page, de route ni d’action d’import — un export ne peut pas être réinjecté depuis l’interface pour modifier les données.',
          'Avatars importés : signature binaire vérifiée, taille bornée, nom de stockage aléatoire, service authentifié avec `nosniff`.',
          '**Modules fail-closed** : la messagerie coupée refuse l’envoi côté serveur ; les pages redirigent ; aucun compteur ne fuit par la navigation.',
        ] },
      ],
    },
    {
      id: 'journaux',
      title: 'Journalisation',
      blocks: [
        { kind: 'list', items: [
          'Logs structurés avec rédaction : jamais de mot de passe, de jeton, de motif privé.',
          'Journal d’audit immuable pour chaque action significative — connexions locales et SSO, décisions, écritures de grand livre, administration, surcharges, cessions, modules, exports — filtrable et exportable.',
          'L’adresse IP brute n’est pas stockée ; les notifications idempotentes n’exposent jamais les motifs.',
        ] },
      ],
    },
    {
      id: 'exploitation',
      title: 'Durcissement de l’exploitation',
      blocks: [
        { kind: 'list', items: [
          'TLS via le reverse proxy. Les en-têtes de sécurité du vhost viennent du bloc partagé `security_headers` de Caddy, hors dépôt : vérifier sur le serveur qu’il envoie bien HSTS, nosniff et Referrer-Policy. L’application pose elle-même la CSP (dont frame-ancestors) et nosniff.',
          'L’environnement et le nom de base sont vérifiés **ensemble** : le seed, les migrations de développement, le reset, les benchmarks et les tests destructifs refusent la base de production et tout hôte non local ; les tests de bout en bout exigent une base explicite et refusent toute URL non locale.',
          'Révocation de session : pas de secret global à faire tourner (jetons opaques hachés en base) ; désactiver un compte ou changer son mot de passe coupe tout ; la durée de vie est bornée.',
          'Sauvegardes quotidiennes avec empreinte, rétention trente jours, restauration vérifiable sans restaurer.',
          'Mots de passe provisoires : transmission par canal sûr, révocation des sessions existantes, changement forcé avant toute action.',
          'Le compte plateforme est unique et explicitement désigné ; un script de normalisation rétrograde tout usurpateur après reprise de base.',
          'Les secrets vivent en fichiers restreints hors du dépôt ; les scripts de captures refusent toute URL non locale et ne tournent que sur une base fictive.',
        ] },
      ],
    },
    {
      id: 'limites',
      title: 'Limites assumées et risques résiduels',
      blocks: [
        { kind: 'p', text: 'Aucune voie d’escalade de privilèges ni de fuite inter-organisation n’est connue. Les limites suivantes sont assumées, avec leur garde-fou et la condition qui commande de les revoir :' },
        {
          kind: 'table',
          headers: ['Limite', 'Garde-fou actuel', 'Condition de révision'],
          rows: [
            ['Limitation de débit en mémoire, mono-processus (un redémarrage vide les compteurs ; production et développement comptent séparément).', 'Accepté à l’échelle d’une organisation unique.', 'Compteur partagé (PostgreSQL) si montée en charge ou multi-instances.'],
            ['Appariement SSO par adresse email : un fournisseur qui ne vérifie pas les emails permettrait la prise d’un compte local.', '`email_verified` exigé quand le fournisseur publie le statut.', 'N’activer le SSO qu’avec un fournisseur vérifiant les emails ; à terme, lier l’identifiant du fournisseur en colonne dédiée.'],
            ['Pas de second facteur local.', 'SSO recommandé pour les comptes sensibles.', 'Étudier un TOTP si l’exposition augmente.'],
            ['Notifications par email absentes : un compte inactif peut rater une action attendue.', 'Rappels internes, compteurs et relances programmées.', 'Brancher un expéditeur avec opt-in par utilisateur.'],
            ['Sauvegardes locales au serveur de production.', 'Dumps quotidiens + empreintes, restauration testable.', 'Réplication externe chiffrée si les données deviennent critiques.'],
            ['Le rafraîchissement de développement depuis la production copie des données réelles sur l’instance de développement.', 'Script sanitarise, sessions purgées, base protégée distincte.', 'Relire le script avant chaque usage ; alternative : ne jamais rafraîchir, reseeder fictif.'],
            ['Célébrations et anniversaires exposent des prénoms aux co-équippiers.', 'Opt-in strict par personne, jamais l’âge ni la date de naissance.', '—'],
          ],
        },
      ],
    },
    {
      id: 'verification',
      title: 'Vérification continue',
      blocks: [
        { kind: 'p', text: 'Chaque contrôle décrit ici est adossé à des tests automatisés : résolution ACL et priorité du refus, cessions d’équipe, interrupteurs de modules, jetons OIDC (signature falsifiée, nonce, audience, échéance), garde de contraste du bandeau, anti-IDOR de bout en bout, résolution des ambiances. La doctrine de preuve : un test de non-régression n’en est un que s’il a été **vu échouer** sur le code d’avant — voir le guide de développement.' },
        { kind: 'callout', tone: 'warn', title: 'À chaque évolution du périmètre', text: 'Nouvelle surface d’entrée ⇒ validation stricte, garde de permission serveur, événement d’audit, test. Maintenir la doctrine — fail-closed, autorisation serveur, audit systématique.' },
      ],
    },
  ],
};
