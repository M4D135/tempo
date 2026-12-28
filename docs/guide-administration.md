# Guide d'administration — régler Tempo finement

Pour les administrateurs et les managers disposant de surfaces de gestion.
Chaque réglage ci-dessous est borné par les droits : vous ne voyez que ce
que votre profil autorise, et le serveur revérifie tout.

## 1. Utilisateurs, rôles, permissions

### Grades et responsabilités

- **Grades** (hiérarchie) : Collaborateur, Manager — seul le grade de plus
  haut niveau s'applique.
- **Responsabilités d'application** : Administration, Auditeur — cumulables
  avec un grade.
- La matrice **Rôles & permissions** édite les permissions de chaque rôle,
  case par case. Les permissions possibles vivent dans un catalogue central
  (`rust/web/catalog.rs`) : une clé y figure, elle est disponible
  partout (moteur, matrice, surcharges).

Dans **Grades et responsabilités**, cliquez sur **Nouveau**. Le formulaire
propose un grade de niveau 10. Choisissez **Responsabilité application**
pour un rôle cumulable de niveau 0. Parcourez les permissions par domaine.
La barre d’espace active ou désactive la permission sélectionnée. **Annuler**
ferme le formulaire et abandonne la saisie.

### Surcharges individuelles (façon Active Directory)

Administration → Utilisateurs → modifier un compte → **Permissions
individuelles**. Pour chaque fonctionnalité :

- **Hérité** : le compte suit ses rôles (état par défaut).
- **Autoriser** : accorde la fonctionnalité à ce compte seul, sans créer
  un rôle dédié.
- **Refuser** : la retire à ce compte, quels que soient ses rôles — un
  refus explicite l'emporte sur tout.

Cas d'usage : couper la messagerie à une personne précise, donner les
pré-validations à un intérimaire, retirer la vue calendrier global à un
compte sensible. Chaque changement est journalisé (audit) et effectif à la
requête suivante. Le compte fondateur (plateforme) ignore les surcharges :
il contourne déjà toute l'ACL.

### Cycle de vie des comptes

Création (mot de passe provisoire transmis à part), édition, désactivation
« offboarding » : transfert des validations en attente, gel des soldes,
conservation de tout l'historique. Le compte fondateur n'est modifiable que
par lui-même.

## 2. Équipes : responsabilités cloisonnées mais souples

Deux endroits, deux usages :

- **Administration → Équipes** : structure complète (couverture, couleurs,
  avatars, rattachements, responsable).
- **Mes équipes** (manager, permission `team.assign.self`) :
  - **Prendre** une équipe *sans* responsable — en un clic, atomique : si
    deux managers cliquent, un seul gagne.
  - **Proposer une cession** à un autre manager (avec message) : il accepte
    — la responsabilité change de main uniquement si vous l'avez toujours —
    ou refuse. Les autres propositions sur la même équipe expirent alors.
  - **Rendre** une équipe : elle redevient orpheline, les propositions en
    cours sont annulées.
  - Les équipes d'un autre manager ne sont **jamais** prenable directement :
    c'est la règle de cloisonnement.

La co-gestion fine passe par les éditeurs de règle (référent + suppléant de
continuité) et les rattachements secondaires datés — voir la fiche équipe.

### Horaires et groupes de rotation

**Organisation de l’équipe** règle les horaires de bureau ou les cycles, les postes, compétences et seuils de couverture, avec des révisions datées. **Groupes de rotation** enregistre des compositions A, B, C ou personnalisées. Appliquez un groupe à une période future, avec un premier jour de cycle et un poste commun. Le rattachement de chaque membre doit couvrir toute la période et aucune affectation ne doit se chevaucher ; sinon l’application entière est refusée.

Les applications conservent leur composition d’origine. Modifier ou archiver un groupe ne réécrit pas son historique et ne change pas le planning publié. Préparez ensuite le planning dans le tableau visuel, ajustez les services, simulez et publiez. La reprise d’une période future entièrement publiée crée un nouveau brouillon ; les horaires restent inchangés jusqu’à la nouvelle publication.

### Renouveler une qualification

Dans **Compétences**, ouvrez **Validité et renouvellements**. Recherchez une
personne ou une compétence. Le filtre **À renouveler dans les 30 jours**
inclut les échéances du jour. **Sans validité aujourd’hui** repère les
qualifications actuellement hors période.

Ouvrez la ligne concernée. Pour dater une qualification illimitée, décochez
**Qualification sans limite de date**. Conservez les périodes passées et
cliquez sur **Ajouter un renouvellement**. Les deux dates sont incluses.
Le début proposé correspond au lendemain de la dernière fin renseignée.
Décalez-le si la qualification a été interrompue. Validez puis consultez
**Historique des dates**. Si un collègue a modifié la fiche entre-temps,
rechargez la page et comparez les versions avant de reprendre la saisie.

## 3. Sites, agences et carte

Administration → **Sites & agences** : nom, adresse complète, code postal,
ville, coordonnées (facultatives, via le lien « Trouver les coordonnées sur
OpenStreetMap ») et calendrier de jours fériés propre au site. Chaque fiche
utilisateur porte son site (visible dans son profil et les listes
d'administration), et la page **Sites & agences** du menu principal montre la
carte de toutes les agences géolocalisées — adresses complètes et effectif
par site. Un site qui porte des comptes se désactive, il ne se supprime pas.

## 4. Fonctionnalités par entreprise et par équipe

**Administration → Fonctionnalités** centralise les activations. L’entreprise
fixe les fonctions disponibles ; une équipe hérite de ces choix ou les désactive.
Les profils préparent les choix, avec aperçu puis enregistrement explicite.
Les droits et paramètres métier restent distincts des activations.

Une désactivation empêche les nouvelles utilisations, mais conserve les historiques,
les droits acquis et les horaires publiés. Une présence ouverte peut être terminée
et les dossiers engagés restent à traiter. La badgeuse peut fonctionner sans planning.

Voir [le détail des fonctions et des règles de désactivation](fonctionnalites.md).

## 5. Message du jour et bandeau LED

Dans **Messages du jour**, choisissez une équipe ou le bandeau commun.
Le compteur indique le nombre de messages actifs disponibles dans cette
portée. Le bandeau commun utilise uniquement des messages communs.

- Pour le **tirage quotidien**, ouvrez **Filtres du tirage**. Sélectionnez
  les thèmes, tons, origines, cultures ou pays. Deux thèmes élargissent le choix.
  Un pays ajouté aux thèmes restreint le résultat. Si le compteur tombe à
  zéro, retirez un critère.
- Cliquez sur **Une idée au hasard** pour proposer un message parmi les
  résultats. Le mode passe en **Choix manuel**. Vérifiez le message puis
  enregistrez pour le conserver.
- Dans **Catalogue**, recherchez un texte, une culture ou un auteur.
  Croisez la recherche avec les filtres de portée, thème, ton et pays.
  Le compteur du catalogue inclut aussi les messages inactifs.
- La diffusion d’un message commun remplace le choix de tous vos bandeaux
  actifs. Ouvrez l’action et confirmez. Pour supprimer un message, vérifiez
  les équipes concernées. Les bandeaux qui l’utilisaient en mode manuel
  repasseront au tirage quotidien.
- **Apparence** (par équipe) : couleur de fond et de texte (une paire
  illisible est automatiquement remplacée par l'encre calculée — le contraste
  est vérifié au rendu), police (application, serif, monospace, arrondie),
  corps de 70 à 160 %, hauteur compacte/normale/haute. **Prévisualisation en
  direct** sous les réglages.
- Pour expérimenter sans écrire : **Ambiances & bandeau LED** (menu
  Administration) — laboratoire de lecture seule.

## 6. Anniversaires, saisons, ambiances

- **Anniversaires** : carte décorée le jour J pour la personne ; alerte
  « pensez à leur souhaiter » pour les collègues du périmètre — uniquement
  les prénoms rendus visibles (jamais l'âge ni la date).
- **Saisons et fêtes** : déco flottement légère sur l'accueil, pilotée par la
  date (Noël, Pâques, saisons, journées spéciales). Respecte
  `prefers-reduced-motion`.
- **Laboratoire** (Administration → Ambiances) : prévisualisez chaque
  ambiance, la carte anniversaire et le bandeau LED avec tous ses réglages.

## 7. Jours fériés et vacances scolaires

- **Jours fériés** : calendriers par site, générateur officiel français
  embarqué (métropole, Alsace-Moselle, outre-mer), ajout manuel protégé.
- **Vacances scolaires** : choisissez la zone (A, B, C, Corse). Le catalogue
  officiel se synchronise alors automatiquement, puis à chaque déploiement
  (A/B/C jusqu'en 2027-2028, Corse jusqu'en 2026-2027). Les boutons permettent
  une relance ciblée et les périodes manuelles restent prioritaires. Les ponts de
  l'Ascension publiés sont inclus. Un encart indique la source, la date de
  vérification, une année manquante et les fins d'été encore provisoires.
  Les jours
  apparaissent teintés dans les calendriers avec légende — purement
  informatifs : rien n'est décompté ni bloqué.

## 8. Soldes, clôture, exports

- **Soldes** : grand livre immuable — allocation, acquisition mensuelle,
  ajustements justifiés, jamais de soustraction silencieuse.
- **Clôture annuelle** : aperçu dry-run puis exécution idempotente (reports,
  expirations selon plafonds).
- **Droits de l'année suivante** : allouez-les avant décembre. Tant qu'aucun
  droit de l'année N+1 n'est crédité, une absence de janvier posée en décembre
  est refusée avec un message qui renvoie vers l'administration ; une alerte
  vous le rappelle à partir du 1er novembre.
- **Exports** : CSV (demandes, soldes, audit) et ICS — journalisés.
- **Projections** : simulation des soldes au fil de l'acquisition.

## 9. Connexion SSO (OIDC)

Variables d'environnement (fichier `env` du service) :

```
OIDC_ISSUER_URL=https://login.microsoftonline.com/VOTRE-TENANT/v2.0
OIDC_CLIENT_ID=…
OIDC_CLIENT_SECRET=…
OIDC_SCOPES="openid email profile"   # optionnel
```

- Sans ces variables : rien n'est exposé, connexion 100 % locale.
- Avec : bouton SSO sur la page de connexion. Flux code d'autorisation +
  PKCE S256, jeton ID vérifié (signature JWKS, émetteur, audience,
  expiration, nonce anti-rejeu).
- L'appariement se fait par **adresse email** (unique par compte) ; l'email
  doit être vérifié côté fournisseur lorsque le fournisseur publie ce statut.
- Créez d'abord les comptes Tempo avec les emails du fournisseur — le SSO
  facilite la connexion, il ne provisionne pas.

## 10. Journal d'audit

Toute action significative y passe : connexions (locales et SSO), décisions,
écritures de grand livre, changements de rôles, surcharges individuelles,
prises et cessions d'équipe, bascules de modules, générations de vacances
scolaires… Filtrable par action, acteur, objet, période.

## 11. Bonnes pratiques

- Un refus individuel plutôt qu'un rôle bananié « juste pour un cas ».
- Une équipe = un responsable clair ; passez par les cessions, pas par les
  changements silencieux en base.
- Coupez ce que vous n'utilisez pas (messagerie, messages du jour) : le
  fail-closed est la philosophie maison.
- Après chaque évolution de rôles : testez avec un vrai compte de chaque
  profil — la matrice se lit, l'écran se vérifie.
