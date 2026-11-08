import type { DocDocument } from '../types';

export const guideUtilisateursDocument: DocDocument = {
  slug: 'guide-utilisateurs',
  label: 'Guide utilisateurs',
  audience: 'Tous, dès le premier jour',
  summary: 'Connexion, congés, planning, Badgeuse, suivi de l’équipe, messagerie et profil.',
  sections: [
    {
      id: 'decouverte',
      title: 'Tempo en douceur',
      blocks: [
        { kind: 'p', text: 'Tempo réunit le planning, les congés et le pointage de votre équipe : qui est là, qui revient quand, et comment poser une absence sans formulaire interminable. Ce guide part de zéro — aucun prérequis technique.' },
        { kind: 'p', text: 'Trois notions suffisent pour commencer :' },
        { kind: 'list', items: [
          '**La demi-journée** : Les soldes de congés se comptent en demi-journées (matin / après-midi). Les horaires publiés et le pointage utilisent des heures précises. Vous pouvez partir à midi ou revenir l’après-midi.',
          '**La pré-validation** : une demande envoyée passe par votre (ou vos) responsable(s). L’historique de chaque étape est conservé.',
          '**Le planning** : le calendrier montre présences et absences de l’équipe ; les motifs privés restent privés.',
        ] },
        { kind: 'callout', tone: 'info', title: 'Cadre de confiance', text: 'Tempo prépare le planning d’équipe ; la décision définitive reste enregistrée dans l’outil officiel RH de l’organisation.' },
      ],
    },
    {
      id: 'planning-pointage',
      title: 'Horaires, échanges et pointage',
      blocks: [
        { kind: 'p', text: '**Mon planning**, sur l’accueil, affiche vos prochains créneaux publiés. **Planning d’équipe** détaille les horaires et les postes. Les présences du calendrier suivent ce planning lorsqu’il est publié ; sinon elles suivent votre rythme individuel.' },
        { kind: 'list', items: [
          '**Responsable** : ouvrez **Organisation de l’équipe** depuis son planning ou **Admin → Équipes**. Choisissez bureau ou cycle, précisez horaires, repos, postes et compétences, puis enregistrez une révision datée.',
          '**Préparer** : générez un brouillon, corrigez les créneaux, puis simulez. Résolvez les blocages et examinez les avertissements avant de publier. Une nouvelle publication remplace uniquement les horaires futurs de la période choisie.',
          '**Remplacer** : depuis un créneau publié, cherchez un remplacement. L’aperçu explique disponibilités, compétences, repos et charge. Le responsable confirme l’affectation ; Tempo revérifie les conditions au moment de l’enregistrement.',
          '**Échanger** : proposez deux créneaux. Le collègue donne son accord, puis un responsable distinct des deux personnes valide. Le planning ne change qu’après ces deux accords.',
          '**Pointer** : si l’équipe l’autorise, ouvrez **Badgeuse** pour enregistrer entrée, pause, reprise et sortie. La journée consultée et les corrections restent accessibles sous votre état actuel.',
        ] },
        { kind: 'p', text: '**Nuits** : la date de service et la charge hebdomadaire sont rattachées au début du créneau. La présence dans le calendrier tient compte des deux dates traversées. Les durées réelles suivent les changements d’heure. Les soldes de congés conservent leur convention en jours et leur rythme individuel.' },
        { kind: 'p', text: 'Les **Paramètres de la badgeuse**, dans l’administration, définissent l’activation et les règles datées de chaque équipe. Le planning bureau ou en cycle et le pointage restent deux sources distinctes : le premier prévoit le service, le second enregistre vos actions.' },
      ],
    },
    {
      "id": "cycles-equipe",
      "title": "Préparer les cycles et lire les rotations",
      "blocks": [
        {
          "kind": "p",
          "text": "Dans Administration → Équipes → Organisation, choisissez Bureau, Exemple 2×8 ou Exemple 3×8, puis **Appliquer au formulaire**. Le choix d’un exemple conserve postes, compétences, seuils et règles de couverture ; les minima sans correspondance restent à définir. Aucun planning publié ne change à cette étape."
        },
        {
          "kind": "p",
          "text": "**Aperçu daté de la rotation** montre les quatorze jours à partir de la date d’application : horaires, repos, nuits et durées réelles. Il est indicatif : les absences, jours fériés et rythmes individuels doivent encore être vérifiés dans le brouillon réel. Les heures impossibles ou les pauses incompatibles avec la durée réelle sont signalées."
        },
        {
          "kind": "p",
          "text": "Après enregistrement, **Affectations datées** utilise la révision applicable à la date de début de chaque personne. Choisissez directement le **Jour du cycle au début de l’affectation**, par exemple « Jour 5 · Nuit ». L’aperçu montre le résultat et Tempo calcule le décalage. Une fin d’affectation limite sa période ; les horaires déjà publiés restent conservés."
        },
        {
          "kind": "p",
          "text": "**Préparer un brouillon pour cette période** ouvre la préparation du planning. Générez, simulez, résolvez les blocages et examinez les avertissements avant de publier. La simulation travaille avec les personnes et disponibilités réelles, et revérifie les sources à la publication."
        },
        {
          "kind": "p",
          "text": "Le planning publié propose **Vue par semaine** et **Liste des créneaux**. La vue par semaine aligne les horaires par personne, affiche les nuits au jour de leur début et permet de parcourir la période par sept jours. La recherche cible un nom ou prénom. Une case « Aucun créneau » ne déclare ni absence ni repos ; les totaux affichés sont des heures prévues, pauses déduites."
        }
      ]
    },
    {
      id: 'groupes-rotation',
      title: 'Responsable : groupes de rotation',
      blocks: [
        { kind: 'p', text: 'Depuis **Organisation de l’équipe**, ouvrez **Groupes de rotation**. Créez un groupe, par exemple A ou B, sélectionnez ses membres et enregistrez sa composition. La recherche et la sélection des résultats facilitent la préparation des grandes équipes.' },
        { kind: 'p', text: 'Dans **Appliquer le groupe à une période**, choisissez une date future, une fin facultative, le premier jour du cycle et le poste commun. L’aperçu montre la rotation. Chaque membre doit être rattaché à l’équipe pendant toute la période. Un chevauchement avec une affectation existante bloque toute l’application : corrigez les périodes avant de recommencer.' },
        { kind: 'p', text: 'L’application crée les affectations préparatoires. **Préparer le planning de cette période** ouvre ensuite le brouillon à simuler et publier. Modifier ou archiver le groupe ne réécrit ni ses applications précédentes ni les horaires publiés. L’historique conserve la composition et le décalage retenus à chaque application.' },
      ],
    },
    {
      id: 'planning-visuel',
      title: 'Responsable : ajuster le planning visuel',
      blocks: [
        { kind: 'p', text: 'Le **Planning visuel du brouillon** aligne les personnes et les dates sur sept jours. Recherchez une personne, parcourez les semaines ou activez **Vue compacte**. Cliquez sur un service pour modifier la personne, la date, le créneau, le poste, les heures ou la pause. Sur ordinateur, un glisser-déposer change la personne et la date ; le formulaire offre les mêmes choix au clavier et sur téléphone.' },
        { kind: 'p', text: 'Les heures saisies concernent ce service uniquement. Un service raccourci ne couvre pas seul tout le créneau requis ; plusieurs services peuvent se relayer si l’effectif nécessaire est présent sur toute l’amplitude. Enregistrez, puis utilisez **Simuler avant publication** : les contrôles vérifient à nouveau couverture, absences, compétences, chevauchements, repos et charge.' },
        { kind: 'p', text: 'Depuis l’éditeur d’un service enregistré, **Examiner les remplaçants** propose des membres de l’équipe avec les obstacles détectés, sans motif privé d’absence. **Choisir** prépare le changement dans le formulaire. Enregistrez puis simulez : une suggestion ne vaut ni accord de la personne ni publication.' },
        { kind: 'p', text: '**Reprendre le publié en brouillon** copie une période future entièrement publiée, avec ses horaires exacts. Le planning publié reste visible et inchangé pendant les ajustements. Si une source a changé entre-temps, Tempo demande une nouvelle vérification avant de publier.' },
      ],
    },
    {
      id: 'badgeuse',
      title: 'Badgeuse : mon service et ma journée',
      blocks: [
        { kind: 'p', text: 'Choisissez votre équipe. En haut, **Ma badgeuse** montre votre état actuel, la journée de service, la dernière action et son heure. Les boutons disponibles suivent cet état :' },
        { kind: 'table', headers: ['État', 'Actions possibles'], rows: [
          ['Hors service', 'Entrée'],
          ['En service', 'Pause ou Sortie'],
          ['En pause', 'Reprise ou Sortie'],
        ] },
        { kind: 'p', text: 'Une sortie pendant une pause termine aussi la pause. Si un service est déjà ouvert dans une autre équipe, le lien affiché permet de le reprendre. L’heure enregistrée vient du serveur ; attendez la confirmation **« enregistrée à… »**, avec la date de service. Pendant l’envoi, les autres actions sont désactivées.' },
        { kind: 'callout', tone: 'info', title: 'Réponse réseau incertaine', text: 'Si la réponse n’a pas pu être confirmée, utilisez **« Vérifier et réessayer la même action »**. Tempo vérifie la tentative d’origine ; si elle était déjà enregistrée, la confirmation le précise sans créer de doublon. Si votre état a changé, relisez l’état actualisé avant de choisir une nouvelle action.' },
        { kind: 'p', text: 'Le temps travaillé et la pause en cours sont marqués **provisoires**. Le panneau indique son heure de lecture ; **Actualiser** relit le serveur. Une estimation qui ne peut plus être actualisée s’arrête et vous avertit. Le prévu vient du planning publié, avec les absences confirmées déduites. **Non publiée** signifie que la durée prévue est inconnue.' },
        { kind: 'callout', tone: 'info', title: 'Consulter hier ne pointe pas pour hier', text: '**Consulter une journée**, plus bas, sert à lire une date et sa chronologie. Les boutons de la Badgeuse enregistrent toujours l’action actuelle. Si les dates diffèrent, un message rappelle les deux journées. Un service publié en cours donne sa date de début, même si vous pointez après minuit ; une session déjà ouverte conserve cette journée.' },
        { kind: 'p', text: 'La journée consultée présente les segments de travail et les pauses enregistrés, le prévu, la chronologie et la validation éventuelle. Les segments encore ouverts ne sont pas inclus dans ses durées enregistrées ; leur estimation figure dans la Badgeuse. Pour un oubli, ouvrez **Proposer une correction justifiée**, indiquez toute la journée corrigée puis transmettez-la. Une autre personne habilitée approuve ou refuse ; les enregistrements d’origine restent conservés. Si les sources ont changé, une nouvelle proposition peut être nécessaire.' },
      ],
    },
    {
      id: 'equipe-maintenant',
      title: 'Responsable : Suivi d’équipe et bilan historique',
      blocks: [
        { kind: 'p', text: '**Suivi d’équipe** réunit la situation de vos équipes autorisées. Choisissez une équipe, vérifiez la date et l’heure de lecture, puis utilisez **Actualiser** pour relire la situation. Chaque personne a un état expliqué et une source : pointages, correction approuvée, planning publié, absence confirmée ou paramètres de l’équipe.' },
        { kind: 'callout', tone: 'info', title: 'Une présence reste à confirmer', text: 'L’absence de pointage ne prouve pas une absence. **Attendu au planning** décrit un service prévu sans entrée enregistrée ; **Absence prévue** provient d’une absence confirmée dans Tempo. **Repos au planning**, **Prévu non publié** et **À vérifier** restent distincts. La tolérance de durée ne sert pas à déclarer un retard.' },
        { kind: 'p', text: '**Rechercher une personne** réduit la liste par nom ou prénom ; le filtre **État** permet ensuite de cibler les personnes à suivre. Les compteurs suivent la recherche, tandis que le filtre d’état réduit les lignes. **Voir la journée** ouvre le détail autorisé, avec ses horaires et corrections.' },
        { kind: 'p', text: 'La file **Corrections à traiter · équipes gérées** rassemble les propositions en attente de toutes vos équipes autorisées et de toutes les dates. Elle reste distincte des filtres de la situation actuelle. **Examiner la correction** ouvre la journée concernée ; **Afficher les corrections suivantes** poursuit la liste. Vos propres corrections sont confiées à un autre responsable.' },
        { kind: 'p', text: '**Pointages à examiner** concerne l’équipe sélectionnée sur une période de 1 à 31 jours. Filtrez par nom ou motif : correction en attente, sortie à vérifier, journée incohérente, prévu sans pointage, écart de durée ou sources à vérifier. Les services publiés encore en cours ne sont pas signalés comme sorties manquantes. Les compteurs suivent la période et le nom ; la liste affiche vingt journées par page.' },
        { kind: 'p', text: '**Examiner la journée** ouvre les traces et les actions autorisées. Une validation dont les sources sont inchangées retire la journée de cette file ; un changement de sources peut la faire réapparaître. Les journées des comptes archivés restent accessibles lorsqu’elles ont des traces. Vos propres journées sont confiées à un autre responsable.' },
        { kind: 'p', text: 'Pour comparer une journée passée, ouvrez **Badgeuse → Bilan de l’équipe**, choisissez la date puis **Afficher**. Le tableau conserve prévu, réalisé, état, corrections et validation ; le nom d’une personne ouvre sa journée. En consultation d’un collègue, aucun bouton ne permet de pointer pour lui. La validation d’une journée constate les durées affichées et reste distincte de l’approbation d’une correction.' },
      ],
    },
    {
      id: 'parametres-badgeuse',
      title: 'Responsable : régler la Badgeuse par équipe',
      blocks: [
        { kind: 'p', text: 'Dans l’administration, ouvrez **Paramètres de la badgeuse** et choisissez l’équipe. **Aujourd’hui** indique la règle en vigueur ; **Changements programmés** signale les révisions futures. L’historique distingue **En vigueur**, **Programmée** et **Historique**. Le formulaire reprend la dernière révision enregistrée, qui peut être future : vérifiez sa date avant de l’enregistrer.' },
        { kind: 'list', items: [
          '**Applicable à partir du** : la nouvelle règle est datée. Elle conserve les anciens pointages et leurs règles.',
          '**Fuseau horaire** et **Heure de changement de journée** : saisissez cette dernière au format **HH:mm**. Hors service publié en cours, avec 04:00 une entrée à 03:30 appartient à la veille. Un service publié en cours donne en priorité sa date de début, même si vous pointez après minuit.',
          '**Tolérance d’écart de durée (minutes)** : compare le temps réalisé au temps prévu, sans arrondir les heures ni fixer un seuil de retard.',
          '**Activation** : cochez à la fois **Activer le pointage pour l’équipe** et **Autoriser le pointage personnel sur le web** pour permettre les nouvelles entrées.',
        ] },
        { kind: 'p', text: '**Enregistrer une nouvelle révision** conserve l’historique. Une révision future attend sa date d’application. Un service ouvert garde la date, le fuseau et la règle de son entrée ; une désactivation empêche les nouvelles entrées mais permet de terminer le service déjà ouvert. Les mêmes principes s’appliquent aux équipes de bureau et aux cycles.' },
      ],
    },
    {
      id: 'se-connecter',
      title: 'Se connecter',
      blocks: [
        { kind: 'list', items: [
          'Ouvrez l’adresse de votre organisation (ex. `https://tempo.example.fr`).',
          '**Compte + mot de passe** : saisissez l’email et le mot de passe transmis par votre administrateur. Au premier accès, Tempo exige un nouveau mot de passe (dix caractères minimum) : il n’est jamais réaffiché, choisissez-le vous-même.',
          '**SSO (si configuré)** : un bouton « Se connecter avec le SSO de l’organisation » apparaît au-dessus du formulaire. Un clic, vous vous authentifiez chez votre fournisseur (Microsoft Entra, Google, clé interne…), et vous revenez connecté. Le mot de passe local reste la roue de secours.',
          'Mot de passe oublié ? Votre administrateur peut en générer un provisoire en quelques secondes — il vous forcera à choisir le vôtre à la première connexion.',
          '« Trop de tentatives » : protection anti-force brute, patientez quelques minutes.',
        ] },
        { kind: 'p', text: 'Vos sessions sont propres à chaque appareil : changer votre mot de passe déconnecte les autres.' },
      ],
    },
    {
      id: 'coque',
      title: 'Autour des pages : menu, recherche, ambiance',
      blocks: [
        { kind: 'p', text: '**La barre latérale** (desktop) se replie et se déploie. Ses groupes — Perso, Management, Administration — sont fixes, mais vous réorganisez et masquez les entrées **à l’intérieur d’un groupe** : bouton « Modifier » en bas de la colonne, puis flèches ↑/↓ et œil par entrée. Tout est enregistré immédiatement et vous suit sur tous vos appareils. Vous pouvez aussi épingler jusqu’à trois raccourcis personnels : choisissez simplement une page dans la liste proposée ; le nom et l’adresse sont remplis pour vous. Le volet « Adresse personnalisée » reste disponible pour les besoins avancés.' },
        { kind: 'p', text: '**La barre supérieure** porte : la recherche (bouton « Rechercher… » ou touche **⌘K / Ctrl+K**), la cloche des notifications (badge de non-lues), le thème clair/sombre, le plein écran et votre menu utilisateur (profil, déconnexion). Sur mobile, une barre inférieure à cinq entrées remplace la colonne, avec le bouton rond « Poser un congé » au centre.' },
        { kind: 'p', text: '**Le liseré d’ambiance** : un fin trait coloré sous la barre supérieure prend la teinte du moment de l’année — jour férié, vacances scolaires, fête, saison. Purement décoratif, il ne prend aucun espace.' },
        { kind: 'p', text: '**La palette de commandes ⌘K** atteint tout au clavier : naviguer (accueil, congés, calendrier, pilotage…), agir (« Poser un congé », « Enregistrer une absence d’équipe », « Basculer le mode sombre ») et **chercher un collaborateur** (dès deux caractères ; la sélection ouvre son calendrier, dans le périmètre autorisé par vos droits).' },
      ],
    },
    {
      id: 'accueil',
      title: 'L’accueil, votre tableau de bord personnel',
      blocks: [
        { kind: 'p', text: 'L’accueil se concentre sur **vous**, avec un tableau de bord personnalisable — bouton « Personnaliser » : réordonnez ou masquez chaque carte, zones « Mon espace perso » et « Management » séparées.' },
        {
          kind: 'image',
          alt: 'Vue d’accueil — les soldes, la prochaine absence et l’équipe du jour',
          src: '/screenshots/documentation-accueil.png',
          caption: 'L’accueil : vos soldes, votre prochaine absence et l’équipe du jour.',
        },
        { kind: 'p', text: '**Les cartes de votre espace perso** :' },
        { kind: 'list', items: [
          '**💰 Mes soldes** : par type de congé, jours disponibles en grand, réservés (demandes en attente) et pris, avec une mini-barre de consommation. Avant allocation : « Les comptes apparaîtront ici dès leur allocation ».',
          '**🌴 Prochaine absence** : dates, type, durée, compte à rebours (« C’est aujourd’hui — profitez-en bien ! », « C’est demain », « Dans N jours »), relais éventuel avec avatar.',
          '**⏳ Demandes en cours** : vos cinq demandes les plus récentes en attente, avec leur statut.',
          '**☕ Mes pauses** : une lecture factuelle de vos vraies coupures — dernière coupure significative, prochaine pause approuvée, jours approuvés à quatre-vingt-dix jours, solde disponible. Aucun score, aucun classement ; le dépliage « Comprendre ces repères » explique la méthode et ses limites.',
        ] },
        { kind: 'p', text: '**Les cartes d’équipe** (si vos droits le permettent) :' },
        { kind: 'list', items: [
          '**👥 L’équipe aujourd’hui, par activité** : une carte par équipe, deux colonnes matin / après-midi, compteur « présents / planifiés », présents listés (point ambre = présence provisoire, demande en attente), absents du créneau, alerte « sous le seuil projeté ». Les motifs restent privés.',
          '**⚖️ Équilibre des pauses** : pour chaque membre, état des coupures, dernière coupure, prochaine pause, horizons à trente / soixante / quatre-vingt-dix jours — motifs privés et types confidentiels exclus du calcul.',
        ] },
        { kind: 'p', text: '**Managers** : la carte « Votre centre de contrôle » résume à pré-valider et absents du jour, avec un accès direct au pilotage.' },
        { kind: 'p', text: '**Trois touches plus personnelles, toujours discrètes et désactivables par l’organisation** :' },
        { kind: 'list', items: [
          '**Le bandeau LED du jour** (si activé) : un message qui défile, aux couleurs de votre équipe, choisi stable pour la journée. Pause au survol.',
          '**Votre anniversaire** : le jour J, une carte vous attend. Votre date de naissance n’est jamais montrée aux autres — seulement le prénom si vous l’avez rendu visible dans votre profil.',
          '**L’ambiance du jour** : un halo coloré statique et très léger, limité au haut de l’accueil, avec une petite pastille vectorielle près de la date. Sa palette suit les saisons et certains jours particuliers, sans emoji ni motif placé derrière les textes.',
        ] },
      ],
    },
    {
      id: 'poser-conge',
      title: 'Poser un congé — l’assistant en cinq étapes',
      blocks: [
        { kind: 'p', text: 'Bouton **« Poser un congé »** (barre latérale, accueil ou bouton central mobile). L’assistant déroule cinq étapes ; on y revient librement par le fil d’étapes cliquable.' },
        { kind: 'p', text: '**1. Type** — cartes des types d’absence actifs, chacune avec son code coloré et, si le type suit un solde, vos jours disponibles. Un clic sélectionne et passe aux dates.' },
        { kind: 'p', text: '**2. Dates** — premier et dernier jour. Journée unique : choix **Journée / Matin / Après-midi**. Plusieurs jours : deux cases « Je commence l’après-midi du premier jour » et « Je reviens l’après-midi du dernier jour ». La **simulation en direct** affiche : jours décomptés et jours calendaires, jours fériés et jours non travaillés non décomptés, répartition sur deux années le cas échéant, et le solde restant — ou le motif d’insuffisance. Les avertissements ambre signalent la prévenance insuffisante, la durée maximale consécutive ou une pré-validation supplémentaire à prévoir.' },
        { kind: 'p', text: 'Dès les dates vérifiées, **« Enregistrer et reprendre plus tard »** conserve les informations déjà saisies dans un brouillon privé. Vous le retrouvez dans **Mes congés** pour poursuivre ; rien n’est envoyé en pré-validation.' },
        { kind: 'p', text: '**3. Équipe (impact)** — les alertes de couverture expliquent les créneaux touchés et les règles bloquantes. **« Chercher d’autres dates »** propose jusqu’à trois périodes dans les quatorze jours avant ou après votre choix, avec le même décompte et sans alerte de couverture au moment de la recherche. **« Choisir ces dates »** met à jour le formulaire et relance sa vérification. Si aucune période équivalente ne convient, vous pouvez ajuster la durée ou échanger avec votre responsable.' },
        { kind: 'p', text: '**4. Détails** — commentaire facultatif pour le responsable, **motif privé** réservé aux personnes autorisées, **personne de relais** dans vos équipes et note de passation pour les absences longues. Selon vos droits, le choix du relais indique ses disponibilités par demi-journée en tenant compte des horaires, fériés, rattachements et absences. Les créneaux à confirmer et les calendriers manquants sont signalés sans montrer le motif des collègues. Vous gardez la possibilité de choisir ce relais et de confirmer la passation avec lui ; ce choix ne vaut pas acceptation de sa part.' },
        { kind: 'p', text: '**5. Récapitulatif** — type, période, quantité, solde après décision, relais, alertes ; boutons « **Envoyer en pré-validation** » et « **Enregistrer comme brouillon** ». L’écran de succès nomme le pré-validateur et propose d’ouvrir la demande.' },
        { kind: 'callout', tone: 'info', title: 'Astuce', text: 'Dans le **calendrier**, le bouton « Sélectionner » permet de choisir directement une ou plusieurs demi-journées — le formulaire arrive pré-rempli.' },
        { kind: 'callout', tone: 'warn', title: 'Dates impossibles', text: 'Fin avant début, combinaisons de demi-journées incohérentes (commencer un multi-jours par « matin seulement », le finir par « après-midi seulement ») : le domaine refuse et le message dit quoi corriger.' },
      ],
    },
    {
      id: 'statuts',
      title: 'Les statuts d’une demande',
      blocks: [
        { kind: 'p', text: 'Une demande traverse une machine à états explicite — chaque changement est horodaté dans la chronologie :' },
        {
          kind: 'table',
          headers: ['Statut', 'Signification', 'Ce que vous pouvez faire'],
          rows: [
            ['Brouillon', 'Enregistrée, pas encore envoyée.', 'Reprendre, soumettre, annuler.'],
            ['En pré-validation', 'Envoyée, attend une décision.', 'Annuler tant que rien n’est décidé.'],
            ['Modifications demandées', 'Le pré-validateur demande des ajustements (commentaire obligatoire).', 'Modifier et resoumettre, ou repasser en brouillon.'],
            ['Pré-validée', 'Acceptée — le solde est consommé.', 'Demander l’annulation ; raccourcir si le congé n’a pas commencé.'],
            ['Non pré-validée', 'Refusée, avec justification.', 'Reprendre les éléments dans une nouvelle demande.'],
            ['Annulation demandée', 'Votre demande d’annulation attend une décision.', 'Attendre la décision (le solde revient si acceptée).'],
            ['Raccourcissement demandé', 'Votre demande de fin anticipée attend une décision.', 'Attendre la décision.'],
            ['Annulée', 'Retirée du planning ; les jours reviennent au solde.', '—'],
          ],
        },
      ],
    },
    {
      id: 'mes-conges',
      title: 'Mes congés — suivi, projection, corrections',
      blocks: [
        { kind: 'p', text: 'La page **Mes congés** regroupe vos absences à venir et votre historique, par année (sélecteur d’années touchées).' },
        { kind: 'list', items: [
          '**Trois compteurs animés** : posés dans l’année, en pré-validation, disponibles.',
          '**Projection fin de période** : solde projeté avec les acquisitions futures à venir ; badge « N jours à perdre » si le plafond de report risque d’être dépassé ; alerte si aucun congé n’est planifié dans les mois qui viennent.',
          '**Onglets « À venir » / « Historique »** : les demandes **consécutives** (sans jour ouvré entre elles, week-ends et fériés « collants » compris) se regroupent en une carte dépliable ; les brouillons restent toujours visibles individuellement.',
          '**Corriger un solde** : si votre organisation l’a activée, demandez une correction (ajouter ou retirer des jours) avec justification — votre manager la valide, le solde ne bouge qu’après son accord. L’historique de vos demandes et des réponses est conservé.',
          '**Exporter** : vos demandes en CSV (jamais le motif privé).',
        ] },
      ],
    },
    {
      id: 'demande-detail',
      title: 'La page détail d’une demande',
      blocks: [
        { kind: 'p', text: 'Depuis « Mes congés » ou une notification : la fiche complète — dates avec demi-journées, type, durée, relais, commentaire, motif privé (encadré, réservé), note de passation, **chaîne de pré-validation** (chaque étape : approbateur, délégation éventuelle, commentaire, état) et **chronologie** horodatée de tous les événements (création, envoi, décisions, annulations, raccourcissements, réaffectations).' },
        { kind: 'p', text: 'Les actions du propriétaire dépendent du statut — reprendre un brouillon, soumettre, annuler (avec confirmation inline), modifier et resoumettre après une demande de modifications, **demander l’annulation** d’une absence pré-validée, ou **raccourcir** (nouvelle date de fin + partie de fin) tant que le congé n’a pas commencé : le système restitue exactement les jours non pris, après décision.' },
      ],
    },
    {
      id: 'calendrier',
      title: 'Le calendrier — six lectures d’une même vérité',
      blocks: [
        { kind: 'p', text: 'Le sélecteur **Vue** propose : **Planning détaillé**, **Équipe compacte**, **Équipe — semaine**, **Mois**, **Agenda** et **Année**. La vue, l’équipe et les filtres sont mémorisés dans votre profil — mêmes réglages sur tous vos appareils. Selon vos droits, le sélecteur d’équipe montre d’autres équipes, ou « Toutes ».' },
        {
          kind: 'image',
          alt: 'Le calendrier en vue mois — matin et après-midi distincts, fériés en doré',
          src: '/screenshots/documentation-calendrier-mois.png',
          caption: 'Le calendrier en vue mois.',
        },
        { kind: 'list', items: [
          '**Planning détaillé / Équipe — semaine** : une ligne par personne, deux colonnes par jour (matin / après-midi), week-ends grisés, fériés dorés, aujourd’hui surligné, ligne de synthèse « Présents » qui passe en rouge sous le seuil de couverture.',
          '**Équipe compacte** : une frise par personne, barres colorées à la couleur de chacun ; les en-têtes de jours sont cliquables (fériés, anniversaires, moments d’équipe).',
          '**Mois / Agenda** : la grille mensuelle (absences, anniversaires, moments d’équipe, « +N autres… ») et sa version mobile en liste.',
          '**Détail du jour** (clic sur un jour) : anniversaires, moments d’équipe, férié et vacances scolaires du jour, et **présence par demi-journée** de chaque personne — présent, présent provisoire (demande en attente), absent, non travaillé, hors équipe.',
          '**Bandeaux de période** : jours fériés (non décomptés), vacances scolaires (informatives — jours travaillés et décomptés normalement), périodes sensibles de l’organisation.',
          '**Moments d’équipe** : si vous gérez une équipe, créez des événements (déjeuner, réunion…) avec récurrence et rappels.',
          '**Export** : « Ajouter à mon calendrier » (partage ou fichier) et « Exporter (ICS) » — absences approuvées et moments d’équipe, sans jamais les anniversaires.',
        ] },
        { kind: 'callout', tone: 'info', title: 'Confidentialité', text: 'Les absences non publiques s’affichent « Absent », sans le type ni le motif, pour tout le monde — y compris en vue globale. Le pied de page du calendrier le rappelle toujours.' },
      ],
    },
    {
      id: 'vue-annee',
      title: 'La vue Année : anticiper sur douze mois',
      blocks: [
        { kind: 'p', text: 'La vue **Année** transforme le calendrier en heatmap : une case par jour, douze mois côte à côte.' },
        {
          kind: 'image',
          alt: 'La vue année en mode équipe — la heatmap et ses fenêtres à risque',
          src: '/screenshots/documentation-calendrier-annee-equipe.png',
          caption: 'La vue Année : la heatmap de l’équipe et ses fenêtres à risque.',
        },
        { kind: 'list', items: [
          '**Mode Équipe** : chaque case colore le taux d’absents face à l’effectif planifié (vert → ambre → rouge). Survole : effectif, absents, fériés et vacances scolaires du jour.',
          '**Mode Membres** : le détail d’une personne — présent, absence pré-validée, absent, non travaillé, hors équipe.',
          '**Fenêtres à risque** : les périodes où absences concentrées × vacances scolaires × couverture minimale s’additionnent, avec sévérité et raisons (badges haute / moyenne / faible). Un éclairage pour répartir les refus ou renforcer — jamais une décision automatique.',
          '**Densité** confort / compacte, mode équipe / membre et équipe suivie mémorisés dans votre profil.',
          '**Plein écran** pour l’écran d’équipe, **Imprimer / PDF** pour une relève papier propre (coquille retirée, mois en deux colonnes).',
        ] },
      ],
    },
    {
      id: 'notifications',
      title: 'Les notifications',
      blocks: [
        { kind: 'p', text: 'La cloche de la barre supérieure compte les non-lues ; le centre liste les cent dernières : décisions sur vos demandes, demandes à pré-valider (pour les responsables), annulations et raccourcissements, corrections de solde, absences enregistrées pour vous, rappels automatiques (pré-validation en attente, absence dès demain, rappels de moments d’équipe). « Ouvrir » marque la notification comme lue et mène à l’objet concerné ; « Tout marquer comme lu » décharge la liste.' },
        { kind: 'p', text: 'Les rappels de pré-validation peuvent rattraper une échéance manquée à partir de J2 ou J5, sans envoyer les deux paliers en rafale. Votre préférence de rappels couvre aussi les absences dès demain. Si l’organisation a configuré les emails, ils complètent les notifications internes ; sans cette configuration, tout reste consultable dans Tempo.' },
        { kind: 'p', text: 'Dans votre profil, trois familles sont désactivables : décisions sur mes demandes, demandes à pré-valider, rappels automatiques. Les alertes essentielles (sécurité, ajustements de solde) restent toujours actives.' },
      ],
    },
    {
      id: 'messagerie',
      title: 'La messagerie interne (si activée)',
      blocks: [
        { kind: 'p', text: 'Si votre organisation a activé la messagerie : échangez avec un collègue ou l’administration. Les conversations sont groupées par correspondant, avec compteur de non-lus dans le menu ; l’ouverture d’une conversation la marque comme lue ; vous pouvez supprimer vos propres messages. L’organisation peut désactiver le module à tout moment — l’historique est conservé et revient à la réactivation.' },
      ],
    },
    {
      id: 'manager',
      title: 'Vous êtes manager ?',
      blocks: [
        { kind: 'p', text: 'Votre accueil reste personnel. La gestion vit dans **Pilotage** :' },
        {
          kind: 'image',
          alt: 'Pilotage — décisions, présences à 14 jours, couverture et absences à venir',
          src: '/screenshots/documentation-pilotage.png',
          caption: 'Le centre de pilotage des managers.',
        },
        { kind: 'list', items: [
          '**⚡ Décisions** : la file des pré-validations à traiter (avec urgence et dates), les annulations et raccourcissements demandés, les corrections de solde. Chaque décision se prend avec le contexte complet : soldes du demandeur, impact équipe, point bas de couverture, commentaire (obligatoire pour un refus ou une demande de modification).',
          '**📈 Présences** : graphique à quatorze jours et liste des demi-journées sous tension. Un déficit confirmé existe avec les absences déjà pré-validées ; un risque dépend encore des demandes en attente. Les horaires, fériés et rattachements datés sont pris en compte, chaque absence provisoire une seule fois. « Voir ce créneau » ouvre le calendrier sur la bonne équipe et la bonne semaine si vos droits le permettent.',
          '**🏖️ Absences** : la frise des absences à venir de chaque collaborateur, matin et après-midi.',
          '**🎮 Gérer** : raccourcis vers vos surfaces (équipes, absence d’équipe, messages du jour, administration selon vos droits).',
        ] },
        { kind: 'p', text: '**Mes équipes** : prenez la responsabilité d’une équipe orpheline (en un clic, atomique — si deux managers cliquent, un seul gagne), proposez sa cession à un autre manager (il accepte ou refuse ; les autres propositions expirent alors), ou rendez une équipe. Vous ne pouvez jamais prendre l’équipe d’un autre : c’est négocié, ou c’est non.' },
        { kind: 'p', text: '**Absence d’équipe** : enregistrez pour un membre de votre périmètre une absence de formation ou de maladie (types dédiés, sans solde) — directement pré-validée, pour tenir le planning à jour ; la personne est notifiée.' },
        { kind: 'p', text: '**Repères de repos de mes équipes** : qui risque de perdre des jours, qui n’a rien planifié — même moteur factuel que votre carte « Mes pauses », sans jugement.' },
      ],
    },
    {
      id: 'profil',
      title: 'Profil et préférences',
      blocks: [
        { kind: 'p', text: 'Le profil s’organise en sections : apparence, thème et police, calendrier, informations, notifications, délégations, sécurité.' },
        { kind: 'list', items: [
          '**Avatar** : studio complet — bibliothèque d’emojis par catégories avec recherche, palette de douze couleurs plus saisie libre, ou import d’une image cadrée (zoom, position). Les initiales restent la valeur par défaut.',
          '**Thème et police** : douze thèmes colorés, chacun en clair et sombre ; quatre polices de lecture. La palette du bandeau LED reste toujours lisible quoi que vous choisissiez.',
          '**Calendrier** : vue préférée et équipe affichée, enregistrées une fois pour tous vos appareils.',
          '**Informations** : date de naissance (privée) et case « afficher mon anniversaire » — le calendrier ne montrera jamais l’année ni l’âge.',
          '**Délégations** : confiez vos pré-validations pour une période (un seul niveau, jamais vers soi-même, pas de chevauchement) — tracées dans l’audit.',
          '**Sécurité** : changement de mot de passe (déconnecte les autres sessions) et déconnexion de la session courante.',
        ] },
      ],
    },
    {
      id: 'agences',
      title: 'Sites et agences',
      blocks: [
        { kind: 'p', text: 'La page **Sites & agences** (menu principal) montre la carte des sites géolocalisés de l’organisation et l’annuaire : adresse complète, effectif par site. C’est aussi là que se vérifie où travaille chacun.' },
      ],
    },
    {
      id: 'souci',
      title: 'En cas de souci',
      blocks: [
        { kind: 'list', items: [
          '« Trop de tentatives » : patientez quelques minutes (protection anti-force brute).',
          'Demande bloquée : vérifiez le message d’impact — il explique toujours quoi faire et à qui parler.',
          'Solde surprenant : ouvrez la fiche — chaque écriture du grand livre est justifiée et datée.',
          'Le reste : votre administrateur voit tout dans le journal d’audit et peut régénérer un mot de passe provisoire.',
        ] },
      ],
    },
  ],
};
