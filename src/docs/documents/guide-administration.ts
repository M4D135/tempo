import type { DocDocument } from '../types';

export const guideAdministrationDocument: DocDocument = {
  slug: 'guide-administration',
  label: 'Guide d’administration',
  audience: 'Administrateurs, managers',
  summary: 'Rôles, équipes, cycles et groupes de rotation, modules, SSO et audit.',
  sections: [
    {
      id: 'configuration-equipe',
      title: 'Configurer une équipe de bout en bout',
      blocks: [
        { kind: 'p', text: '**Administration → Équipes → Configurer l’équipe** réunit cinq étapes : outils, horaires, affectations, badgeuse et vérification. Le lien existe aussi depuis les fonctionnalités et l’organisation de l’équipe. Chaque étape enregistre ses propres réglages ; changer d’étape demande confirmation si des modifications restent à enregistrer.' },
        { kind: 'p', text: 'Choisissez la date à vérifier. Le récapitulatif lit les règles réellement applicables, les rattachements et les affectations de cycle à cette date. Une révision future ne rend pas l’équipe prête plus tôt. Les outils désactivés ne demandent pas de paramétrage ; la badgeuse seule fonctionne sans groupes ni planning.' },
        { kind: 'list', items: [
          '**Cycles multiples** : conservez le cycle principal et ajoutez des cycles nommés. Une affectation individuelle ou l’application d’un groupe choisit son cycle, son poste, son décalage et ses dates.',
          '**Couverture** : positionnez les pauses dans les créneaux et définissez des besoins datés, par jour et plage horaire. Ces plages remplacent le minimum habituel pour le poste et le créneau aux dates choisies : ajoutez toutes les plages à couvrir. Une pause positionnée retire la personne de la couverture pendant cette plage. Les anciennes pauses exprimées uniquement en minutes n’interrompent pas la couverture tant que leurs horaires ne sont pas définis.',
          '**Règles** : le repos et le volume hebdomadaire peuvent avertir ou bloquer. Les avertissements acceptés lors de la publication ou du remplacement nécessitent une justification conservée dans l’audit. Le choix « Comportement historique » conserve les avertissements à la publication et les blocages au remplacement ; sélectionner explicitement Avertir ou Bloquer applique le même niveau aux deux opérations.',
          '**Brouillons** : nommez vos scénarios, retrouvez-les avec la recherche et les pages, archivez puis restaurez-les. L’ajustement du jour porte uniquement sur les services qui n’ont pas commencé. Le jour suit le fuseau de l’équipe ; l’ajustement expire au changement de journée dans ce fuseau.',
          '**Remplacements** : depuis le planning publié, consultez les personnes compatibles et la répartition récente des nuits, week-ends et heures. Vérifiez la simulation avant de confirmer.',
        ] },
      ],
    },
    {
      id: 'releve-validite',
      title: 'Relève des services et validité des compétences',
      blocks: [
        { kind: 'p', text: '**Cahier de relève** est une fonctionnalité optionnelle, désactivée initialement, qui dépend du planning. Le responsable prépare des consignes, incidents et suites à donner pour une journée ou un service publié. La publication conserve une version ; chaque personne confirme explicitement la lecture de cette version. Modifier la relève ne transforme pas une ancienne lecture en lecture du nouveau texte.' },
        { kind: 'p', text: '**Administration → Compétences** permet de définir des périodes de validité par personne, avec historique des modifications et visibilité des échéances. Une compétence historique sans période reste sans limite. Le planning, la couverture et les suggestions vérifient la validité pendant le service, y compris pour une nuit qui passe au jour suivant.' },
        { kind: 'p', text: '**Badgeuse → Bilan par semaine ou par mois** compare la semaine ou le mois : prévu connu, temps enregistré, pauses, écarts et journées validées. Une durée en cours ou une journée non validée reste provisoire ; un prévu inconnu n’est jamais remplacé par zéro. Les corrections reprennent la chronologie effective et permettent de comparer la proposition avant son envoi.' },
        { kind: 'p', text: 'Les rappels de sortie oubliée s’activent dans les règles datées de la badgeuse, avec délai, heures de silence et remontée facultative au responsable. Ils apparaissent dans Tempo selon la préférence de rappels de chaque destinataire. Sans service publié, Tempo ne suppose pas une heure de sortie ; aucune sortie n’est enregistrée automatiquement.' },
      ],
    },
    {
      id: 'cadre',
      title: 'Régler Tempo finement',
      blocks: [
        { kind: 'p', text: 'Pour les administrateurs et les managers disposant de surfaces de gestion. Chaque réglage est borné par les droits : vous ne voyez que ce que votre profil autorise, et le serveur revérifie tout — l’interface masque, le serveur décide. Toute action significative est journalisée dans l’audit.' },
      ],
    },
    {
      id: 'permission-modele',
      title: 'Le modèle de permissions',
      blocks: [
        { kind: 'p', text: 'Quatre étages, dans l’ordre de résolution :' },
        { kind: 'list', ordered: true, items: [
          '**Grades** (hiérarchie) : Collaborateur, Manager — en cas de cumul, seul le niveau maximal s’applique.',
          '**Responsabilités d’application** : Administration, Auditeur — cumulables avec un grade et entre elles.',
          '**Surcharges individuelles** (façon Active Directory) : par compte et par fonctionnalité, **Hérité** (suit les rôles), **Autoriser** (accorde, sans créer un rôle dédié), **Refuser** (retire — un refus explicite l’emporte sur tout).',
          '**Compte plateforme** : le compte fondateur contourne explicitement l’ACL (documenté, unique, non administrable par l’administration d’organisation).',
        ] },
        { kind: 'p', text: 'Les rôles personnalisés s’ajoutent aux profils système. La matrice **Rôles & permissions** (Administration → Rôles) édite chaque rôle case par case ; les profils système sont protégés dans leur structure (seuls le niveau du grade et la visibilité calendrier global se règlent). Des gardes anti-verrouillage empêchent de vous retirer à vous-même la gestion des rôles, ou de casser le grade Manager d’un responsable qui a encore des équipes.' },
        { kind: 'p', text: 'Les profils système par défaut :' },
        {
          kind: 'table',
          headers: ['Profil', 'Nature', 'Portée'],
          rows: [
            ['Administration', 'Responsabilité', 'Toutes les permissions de l’organisation.'],
            ['Manager', 'Grade', 'Base collaborateur + vue et pré-validation d’équipe, enregistrement d’absence d’équipe, validation des corrections de solde, réglages de continuité, messages du jour de ses équipes, projections d’équipe, prise d’équipe orpheline.'],
            ['Employé', 'Grade', 'Ses demandes, ses soldes, correction de son solde, calendrier (équipe et global selon réglage), messagerie, délégations, ses projections.'],
            ['Auditeur', 'Responsabilité', 'Lecture seule : toutes les demandes, soldes d’équipe, exports, audit, calendrier global.'],
          ],
        },
      ],
    },
    {
      id: 'permission-catalogue',
      title: 'Catalogue des permissions',
      blocks: [
        { kind: 'p', text: 'Les trente-neuf permissions du catalogue central (`src/server/acl/permissions.ts`) — une clé y figure, elle est disponible partout (moteur, matrice, surcharges) :' },
        {
          kind: 'table',
          headers: ['Groupe', 'Permissions'],
          rows: [
            ['Demandes', 'Créer / modifier / voir ses demandes · voir celles de son équipe · voir toutes · approuver son équipe · approuver n’importe laquelle · annuler n’importe laquelle · enregistrer une absence pour son équipe.'],
            ['Soldes', 'Voir ses soldes · voir ceux de son équipe · ajuster un solde · allouer des jours · demander une correction de son solde · valider les corrections assignées.'],
            ['Administration', 'Gérer utilisateurs · rôles · équipes · s’attribuer une équipe orpheline · règles de couverture assignées · types · politiques · jours fériés · périodes sensibles · compétences · demandes de compte · exports · audit.'],
            ['Calendrier & messagerie', 'Voir le calendrier de son équipe · de toute l’organisation · gérer les moments d’équipe (siens / tous) · configurer types et rappels d’événements · messages du jour (ses équipes / tous) · envoyer des messages · gérer ses délégations.'],
            ['Pilotage avancé', 'Gérer la période de congés · l’acquisition des droits · voir ses projections · celles de ses équipes.'],
          ],
        },
        { kind: 'p', text: 'L’accès au centre d’administration s’ouvre dès qu’une des permissions de gestion est détenue ; le hub n’affiche alors que les tuiles autorisées.' },
      ],
    },
    {
      id: 'utilisateurs',
      title: 'Utilisateurs — création, édition, surcharges',
      blocks: [
        { kind: 'p', text: 'Administration → Utilisateurs. Le formulaire couvre : email, prénom, nom, date de naissance (privée) avec case « anniversaire visible », profils système (cumulables), **mode confiance** (demandes pré-validées d’office, managers alertés), équipe principale, responsable hiérarchique (parmi les comptes pouvant approuver), rythme de travail, site.' },
        { kind: 'list', items: [
          '**Création** : mot de passe provisoire généré, affiché une seule fois — à transmettre par un canal sûr. La personne doit choisir le sien à la première connexion.',
          '**Édition** : gardes d’intégrité — pas son propre manager, pas de retrait du grade Manager tant que des équipes ou des rapports subsistent, pas de retrait de son propre accès Administration.',
          '**Mot de passe** : réinitialisation (dix caractères minimum), sessions du compte coupées, changement forcé.',
          '**Permissions individuelles** : éditeur par groupe — pour chaque permission, l’état hérité, la surcharge ALLOW/DENY éventuelle et l’état effectif. Effet à la requête suivante, avant/après journalisé.',
        ] },
      ],
    },
    {
      id: 'offboarding',
      title: 'Désactivation et offboarding',
      blocks: [
        { kind: 'p', text: 'Trois niveaux ; l’historique métier reste toujours dans l’organisation :' },
        { kind: 'list', items: [
          '**Désactivation simple** : sessions coupées, délégations en tant que délégataire révoquées, compte retiré des listes actives. Réactivation possible (les soldes gelés par un offboarding ne se dégèlent pas automatiquement — une correction explicite est requise).',
          '**Offboarding complet** (modale dédiée, avec aperçu à effet nul) : validations en attente réaffectées (délégation du partant, sinon son manager, sinon un administrateur), corrections de solde réaffectées, absences à venir annulées et restituées sur les comptes du partant (les absences déjà commencées restent à traiter), délégations coupées, **comptes de soldes gelés** (conservés, plus d’acquisition), sessions purgées, compte désactivé et marqué traité. Un filet nocturne traite les désactivations oubliées.',
          '**Suppression définitive** : disponible après désactivation. Une confirmation nominative efface l’identité, l’email, l’avatar, les accès et les préférences ; les historiques de congés, validations et soldes restent rattachés au libellé neutre « Utilisateur supprimé ». Réattribuez d’abord les équipes, collaborateurs directs et responsabilités de continuité.',
        ] },
      ],
    },
    {
      id: 'equipes',
      title: 'Équipes — structure et continuité',
      blocks: [
        { kind: 'p', text: 'Administration → Équipes. Chaque fiche porte : nom, description, **responsable**, **référent de continuité et suppléant** (ils règlent les seuils de l’activité), couleur, avatar, et la règle de couverture — seuil en nombre absolu ou en pourcentage de l’effectif planifié, mode Aucun / Avertissement / Bloquant.' },
        { kind: 'p', text: 'La fiche équipe gère les **rattachements** : principale (structurelle) ou secondaire **daté** (du… au…, bornes incluses) — un même rattachement ne peut être les deux, et l’effectif affiché ne compte jamais deux fois la même personne. Le périmètre des managers (calendrier, validations, couverture) suit ces rattachements au jour le jour.' },
        { kind: 'p', text: 'Côté manager, **Mes équipes** couvre la vie des responsabilités : prise d’orpheline atomique, cessions négociées (proposition avec message, acceptation sous garde concurrente — le cédant doit toujours être responsable au moment de la décision), restitution. Une équipe dirigée ne se prend jamais directement.' },
      ],
    },
    {
      id: 'organisation-horaires',
      title: 'Horaires et groupes de rotation par équipe',
      blocks: [
        { kind: 'p', text: '**Organisation de l’équipe** configure les horaires de bureau ou les cycles, les postes, les compétences et les règles de couverture. Les exemples 2×8 et 3×8 préparent le formulaire ; leur application doit être enregistrée explicitement avec une date. L’aperçu reste indicatif jusqu’à la simulation du planning réel.' },
        { kind: 'p', text: '**Groupes de rotation** enregistre des compositions réutilisables, par exemple A, B et C. Appliquez un groupe à une période future avec un premier jour de cycle et un poste commun. Tous les membres doivent couvrir la période dans l’équipe et n’avoir aucune affectation concurrente ; sinon aucune affectation du groupe n’est créée.' },
        { kind: 'p', text: 'Modifier la composition ou archiver un groupe conserve les applications précédentes. Les exceptions restent gérées dans les affectations datées et les services du brouillon. Une application de groupe prépare le planning : elle ne publie pas les horaires. Dans **Planning d’équipe**, ajustez le tableau visuel, simulez et publiez lorsque les contrôles sont résolus.' },
        { kind: 'p', text: '**Paramètres de la badgeuse** conserve séparément les règles de pointage datées par équipe. L’activation est explicite. **Suivi d’équipe → Pointages à examiner** donne une file filtrable par période, personne et motif ; les corrections et validations restent dans le détail de chaque journée.' },
      ],
    },
    {
      id: 'types',
      title: 'Types d’absence et politiques',
      blocks: [
        { kind: 'p', text: 'Administration → Types & politiques. Chaque type se crée avec un code court unique, un libellé, une couleur, une confidentialité, et vit avec une **politique** que vous éditez champ par champ :' },
        { kind: 'list', items: [
          '**Confidentialité** : Public (le type se voit), Masqué (« Absent »), Sensible (masqué + motif privé facultatif).',
          '**Délai de prévenance** minimal en jours ; **durée maximale consécutive** ; **seuil de validation supplémentaire** au-delà duquel une seconde étape (n+2 ou administration) s’ajoute.',
          '**Suivi de solde** : solde requis pour soumettre, réservation dès la soumission (deux demandes ne peuvent pas dépenser le même jour), découvert autorisé et son plafond.',
          '**Compter comme pause planifiée** : réservé aux types publics — c’est la matière des repères de repos.',
        ] },
        { kind: 'callout', tone: 'info', title: 'Politiques datées', text: 'Les politiques portent une validité (depuis / jusqu’à) : la plus récente applicable à une date fait foi, et les demandes matérielisées conservent le workflow réellement appliqué même si la configuration change ensuite.' },
      ],
    },
    {
      id: 'sites',
      title: 'Sites, agences et carte',
      blocks: [
        { kind: 'p', text: 'Administration → Sites & agences : nom, adresse complète, code postal, ville, coordonnées facultatives (lien « Trouver les coordonnées sur OpenStreetMap ») et **calendrier de jours fériés propre au site**. Chaque fiche utilisateur porte son site ; la page publique du menu montre la carte des agences géolocalisées avec effectifs. Un site qui porte des comptes se désactive, il ne se supprime pas.' },
      ],
    },
    {
      id: 'feries',
      title: 'Jours fériés et vacances scolaires',
      blocks: [
        { kind: 'list', items: [
          '**Calendriers de fériés** : un ou plusieurs par organisation, chacun rattaché à des sites et à une zone française (métropole, Alsace-Moselle, outre-mer). Le **générateur officiel** crée ou corrige une plage d’années en un clic (source « Officiel ») ; l’ajout manuel reste possible (ponts locaux, source « Manuel »).',
          '**Vacances scolaires** : choisissez la zone (A, B, C, Corse) — sans zone, le module est éteint. Le catalogue officiel se synchronise automatiquement au changement de zone et à chaque déploiement ; les boutons permettent aussi une relance ciblée et les périodes manuelles restent prioritaires. Un encart indique la source, la fraîcheur et toute année encore non publiée. Les jours apparaissent teintés dans les calendriers, alimentent les fenêtres à risque de la vue Année et **l’ambiance visuelle** — jamais les décomptes.',
        ] },
      ],
    },
    {
      id: 'modules',
      title: 'Fonctionnalités de l’entreprise et des équipes',
      blocks: [
        { kind: 'p', text: '**Administration → Fonctionnalités** rassemble les choix de Tempo : congés, aide au dépôt, relais, soldes prévisionnels, planning, cycles, groupes, échanges, badgeuse, corrections, événements, communication et ambiances. Un profil prépare les choix ; vérifiez leur effet puis enregistrez.' },
        { kind: 'p', text: 'L’entreprise fixe les fonctionnalités disponibles. Chaque équipe hérite de ces choix ou les désactive dans son périmètre. Un responsable ne peut pas réactiver ce que l’entreprise a arrêté. Les dépendances apparaissent dans les cartes : le pointage peut fonctionner sans planning, tandis que les groupes et échanges nécessitent le planning.' },
        { kind: 'p', text: 'L’activation n’accorde aucun droit et ne remplace pas les paramètres métier. Le parcours **Configurer l’équipe** réunit les outils, horaires, affectations et règles de badgeuse ; les écrans dédiés restent accessibles. Installer cette configuration ne change aucun paramètre existant.' },
        { kind: 'p', text: 'Une désactivation retire les nouvelles actions et les refuse aussi côté serveur. Les historiques, soldes et horaires publiés sont conservés. Une présence ouverte peut être terminée ; les demandes, corrections et échanges déjà engagés restent à traiter. Les acquisitions et clôtures de droits restent indépendantes du module congés.' },
        { kind: 'p', text: 'Les fonctions communes — messagerie privée, exports, abonnements calendrier, vacances scolaires, anniversaires et décors — se règlent pour toute l’entreprise. Les abonnements arrêtés sont suspendus sans perdre leur lien. Les rappels d’événements et nouvelles alertes de projection suivent les choix correspondants.' },
      ],
    },
    {
      id: 'led',
      title: 'Messages du jour et bandeau LED',
      blocks: [
        { kind: 'list', items: [
          '**Catalogue** : messages communs (toutes équipes) ou réservés à une équipe, avec thème, ton, origine, culture, pays, registre adulte optionnel.',
          '**Configuration par équipe** : titre facultatif, mode tirage quotidien (stable toute la journée, redémarrages compris) ou choix manuel, filtres, autorisation du registre adulte.',
          '**Diffusion** : affecte un message commun à toutes vos équipes d’un coup.',
          '**Bandeau partagé** : dans la portée « Toutes les équipes », une configuration unique servant tout le monde — l’enregistrement la persiste et la propage à chaque équipe active, en remplaçant leurs personnalisations ; le message manuel éventuel doit être commun.',
          '**Appliquer à toutes les équipes** : depuis un bandeau d’équipe, copie en un clic la configuration d’un bandeau (activation, titre, registre, filtres, apparence LED) sur toutes les équipes actives — le mode et le message manuel ne suivent que si le message choisi est commun à l’organisation. Réservé à la gestion de tous les messages du jour, avec confirmation et journalisation.',
          '**Apparence LED** (par équipe) : couleur de fond et de texte (le rendu vérifie le contraste réel et retombe sur l’encre calculée si la paire est illisible), police (application, serif, monospace, arrondie), corps de soixante-dix à cent soixante pour cent, hauteur compacte / normale / haute. **Prévisualisation en direct** sous les réglages.',
        ] },
      ],
    },
    {
      id: 'celebrations',
      title: 'Célébrations et ambiances',
      blocks: [
        { kind: 'p', text: 'Administration → Ambiances & célébrations. Les célébrations se règlent finement : emoji et couleur d’accent des anniversaires, carte du jour J, alerte aux collègues, décor d’ambiance et son intensité (normale ou discrète).' },
        { kind: 'p', text: 'Le **système d’ambiances** teinte le haut de l’accueil et le liseré de la barre supérieure selon le moment de l’année, résolu par priorité : jour férié, vacances scolaires de la zone configurée, jour spécial (Épiphanie, Saint-Valentin, fête de la musique, Halloween, rentrée…), puis saison astronomique. Le décor associe un halo graphique statique et borné à une petite pastille vectorielle près de la date : aucun emoji ni motif ne traverse les textes ou les cartes. Le **laboratoire** de la même page prévisualise chaque palette sans attendre la bonne date. Chaque moment peut être activé, coupé ou recevoir une couleur d’accent personnalisée.' },
      ],
    },
    {
      id: 'pilotage',
      title: 'Pilotage — anticiper les quatorze prochains jours',
      blocks: [
        { kind: 'p', text: '**Demi-journées sous tension** présente les équipes, dates et créneaux sous les seuils d’effectif configurés. **Déficit confirmé** concerne les absences déjà pré-validées ; **Risque si pré-validé** dépend des demandes encore en attente. Le calcul suit les horaires, fériés et rattachements à leur date effective, sans compter deux fois une même absence provisoire.' },
        { kind: 'p', text: 'Chaque ligne indique l’effectif disponible et le minimum attendu. Le lien **« Voir ce créneau »** ouvre la bonne semaine et équipe du calendrier, dans le périmètre autorisé. Sans seuil actif, l’écran le précise : aucune alerte affichée ne constitue alors une garantie de couverture.' },
      ],
    },
    {
      id: 'livraison-notifications',
      title: 'Livraison des notifications',
      blocks: [
        { kind: 'p', text: '**Administration → Livraison des notifications** est accessible aux comptes autorisés à gérer les utilisateurs. Le suivi reste limité à leur organisation et affiche les compteurs ainsi que les derniers événements techniques, sans destinataire ni contenu privé.' },
        { kind: 'p', text: 'Les emails sont à envoyer, en cours, remis au serveur email, non envoyés, expirés ou en échec. La remise confirme l’acceptation par le serveur, sans garantir l’arrivée en boîte ni la lecture. Les échecs temporaires sont réessayés dans une fenêtre de vingt-quatre heures ; un événement devenu inutile ou un destinataire désactivé est ignoré.' },
        { kind: 'p', text: 'Sans configuration email, les notifications internes restent disponibles et les anciens emails ne sont pas expédiés lors d’une activation ultérieure. L’indicateur « configuré » décrit les paramètres présents ; l’exploitation doit vérifier un envoi et une réception réels avant d’annoncer la livraison opérationnelle.' },
      ],
    },
    {
      id: 'soldes',
      title: 'Soldes, allocation, clôture, projections',
      blocks: [
        { kind: 'list', items: [
          '**Soldes** : par collaborateur, cartes par type (droits, ajusté, réservé, consommé, disponible) et grand livre des dernières écritures. **Ajustement individuel** : justification obligatoire, granularité demi-journée, garde anti-double-encaissement ; correction exceptionnelle sur période clôturée ou gelée possible uniquement avec confirmation explicite.',
          '**Allocation groupée** : un type, un exercice, une date d’attribution (bornée aux vraies dates de la période de congés), une quantité et une justification, pour tous les actifs, une équipe ou une sélection de personnes. Un aperçu obligatoire détaille les personnes créditées, les comptes gelés ou verrouillés ignorés et le total ; la confirmation est liée à cet aperçu. Le début d’un exercice futur est accepté pour préfinancer N+1. Chaque crédit passe par le grand livre, l’opération est journalisée et rejouer la même soumission n’alloue rien de plus.',
          '**Droits de l’année suivante** : allouez-les avant décembre. Tant qu’aucun droit de l’année N+1 n’est crédité, une absence de janvier posée en décembre est refusée avec un message qui renvoie vers l’administration ; une alerte vous le rappelle à partir du 1er novembre.',
          '**Clôture annuelle** : aperçu à effet nul (dry-run) par compte — disponible, report selon plafond, expiration — puis exécution idempotente : expiration sur l’année close, report sur la suivante, comptes verrouillés. La période de référence suit le début de période de congés de l’organisation (pas forcément le premier janvier).',
          '**Période CP & acquisitions** : mois/jour de début de la période (une période en cours d’année s’étend sur l’année suivante), fenêtre d’alerte « sans congé », et taux d’acquisition mensuel par politique (zéro = pas d’acquisition).',
          '**Projections** : simulation des soldes fin de période avec acquisitions futures, jours à perdre au-delà du plafond de report, alerte inactivité — pour vous, vos équipes ou l’organisation selon les droits.',
        ] },
      ],
    },
    {
      id: 'sso',
      title: 'Connexion SSO (OIDC)',
      blocks: [
        { kind: 'p', text: 'Administration → Connexion SSO. Champs : interrupteur d’activation, URL d’émetteur (le gabarit Microsoft Entra avec identifiant de tenant est accepté), identifiant client, **secret client masqué après enregistrement**, scopes (doivent contenir `openid`). La page affiche l’URL de retour exacte à déclarer chez le fournisseur.' },
        { kind: 'list', items: [
          'Sans configuration : rien n’est exposé, connexion cent pour cent locale.',
          'Avec : bouton SSO sur la page de connexion. Flux code d’autorisation + PKCE, jeton ID vérifié (signature JWKS, émetteur, audience, expiration, nonce anti-rejeu).',
          'L’appariement se fait par **adresse email** (unique par compte) ; l’email doit être vérifié côté fournisseur lorsque le fournisseur publie ce statut.',
          'Créez d’abord les comptes avec les emails du fournisseur — le SSO facilite la connexion, il ne provisionne pas.',
        ] },
        { kind: 'callout', tone: 'info', title: 'Secours', text: 'La base prime sur l’environnement ; le mot de passe local reste toujours disponible, y compris pour débloquer une mauvaise configuration SSO.' },
      ],
    },
    {
      id: 'comptes',
      title: 'Demandes d’ouverture de compte',
      blocks: [
        { kind: 'p', text: 'Un formulaire public permet de demander un compte (avec code d’espace de l’organisation). Chaque demande se traite dans Administration → Demandes de compte : refus avec note, ou approbation avec choix de l’équipe — le compte est créé avec le profil Collaborateur, rattaché au responsable de l’équipe, mot de passe provisoire affiché une fois. La réponse publique est identique que l’email existe ou non (anti-énumération), et chaque décision est journalisée.' },
      ],
    },
    {
      id: 'exports-audit',
      title: 'Exports et journal d’audit',
      blocks: [
        { kind: 'p', text: '**Exports** (Administration → Exports) : demandes de l’organisation (jamais le motif privé), soldes de l’année, calendrier des absences en ICS et miroir du calendrier source. Chaque export est journalisé et neutralise l’injection de formules.' },
        { kind: 'p', text: '**Journal d’audit** : toute action significative — connexions locales et SSO, décisions, écritures de grand livre, gestion des comptes et des rôles, surcharges, cessions d’équipe, modules, fériés, exports… — filtrable par famille (demandes, soldes, utilisateurs, comptes, configuration, connexions), paginé, exportable. Sans données sensibles, sans adresse IP brute.' },
      ],
    },
    {
      id: 'bonnes-pratiques',
      title: 'Bonnes pratiques',
      blocks: [
        { kind: 'list', items: [
          'Un refus individuel plutôt qu’un rôle ad hoc « juste pour un cas ».',
          'Une équipe = un responsable clair ; passez par les cessions, jamais par les changements silencieux en base.',
          'Coupez ce que vous n’utilisez pas (messagerie, messages du jour) : le fail-closed est la philosophie maison.',
          'Après chaque évolution de rôles : testez avec un vrai compte de chaque profil — la matrice se lit, l’écran se vérifie.',
          'Préparez vos clôtures avec le dry-run, et vérifiez après coup l’état des comptes verrouillés.',
        ] },
      ],
    },
  ],
};
