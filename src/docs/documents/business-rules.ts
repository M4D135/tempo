import type { DocDocument } from '../types';

export const businessRulesDocument: DocDocument = {
  slug: 'business-rules',
  label: 'Règles métier',
  audience: 'Développeurs, RH',
  summary: 'Calculs, demi-journées, fériés, couverture, confidentialité.',
  sections: [
    {
      id: 'cadre',
      title: 'Un moteur configurable',
      blocks: [
        { kind: 'p', text: 'Tempo fournit un **moteur configurable et déterministe** : il applique les règles que l’entreprise configure — il ne détermine jamais la conformité d’une demande au droit du travail. Chaque règle vit dans le domaine pur (`src/server/domain/`), testée isolément ; aucune écriture ne contourne le moteur.' },
      ],
    },
    {
      id: 'duree',
      title: 'Calcul de durée',
      blocks: [
        { kind: 'p', text: 'Granularité : **la demi-journée (0,5)**, exacte en calcul binaire. Pour chaque jour de la période, dans l’ordre :' },
        { kind: 'list', ordered: true, items: [
          'jour férié du site ⇒ 0 (jamais décompté, aucun créneau planifié) ;',
          'jour non travaillé du **rythme individuel** (week-end, mercredi d’un temps partiel) ⇒ 0 ;',
          'premier jour en « après-midi seulement » / dernier jour en « matin seulement » ⇒ 0,5 ;',
          'sinon : matin (0,5 si travaillé) + après-midi (0,5 si travaillé).',
        ] },
        { kind: 'p', text: 'Exemples vérifiés par les tests (`tests/unit/duration.test.ts`) :' },
        {
          kind: 'table',
          headers: ['Demande', 'Contexte', 'Décompté'],
          rows: [
            ['vendredi → mardi', 'week-end non travaillé', '**3 j**'],
            ['lun 13/07 → mer 15/07', 'mardi 14/07 férié', '**2 j**'],
            ['lun → ven', 'temps partiel sans mercredi', '**4 j**'],
            ['lun (après-midi) → mer (matin)', 'temps plein', '**2 j**'],
            ['29/12 → 05/01', 'fériés 25/12 et 01/01', '**6 j**, répartis 4 j sur l’année N et 2 j sur N+1'],
          ],
        },
        { kind: 'p', text: 'Combinaisons refusées avec message explicite : fin avant début ; journée unique incohérente (matin + après-midi séparés) ; un multi-jours qui commencerait par « matin seulement » ou finirait par « après-midi seulement ».' },
        { kind: 'p', text: 'Le rythme individuel est une grille de sept jours (matin / après-midi travaillés ou non) ; sans grille propre, Tempo applique le temps plein lundi–vendredi. Les fériés applicables viennent du **calendrier du site** du demandeur (à défaut, le calendrier unique de l’organisation — sinon la soumission est refusée avec l’erreur explicite).' },
      ],
    },
    {
      id: 'statuts',
      title: 'Statuts et transitions',
      blocks: [
        { kind: 'p', text: 'Huit statuts, une machine à états explicite — toute évolution passe par `nextStatus`, nulle part ailleurs :' },
        {
          kind: 'table',
          headers: ['Action', 'Depuis', 'Vers', 'Qui'],
          rows: [
            ['Soumettre', 'Brouillon, Modifications demandées', 'En pré-validation', 'Le collaborateur'],
            ['Pré-valider', 'En pré-validation', 'Pré-validée', 'L’approbateur de la dernière étape'],
            ['Refuser', 'En pré-validation', 'Non pré-validée', 'L’approbateur (commentaire obligatoire)'],
            ['Demander des modifications', 'En pré-validation', 'Modifications demandées', 'L’approbateur (commentaire obligatoire)'],
            ['Repasser en brouillon', 'Modifications demandées', 'Brouillon', 'Le collaborateur'],
            ['Annuler', 'Brouillon, En pré-validation, Modifications demandées', 'Annulée', 'Le collaborateur'],
            ['Demander l’annulation', 'Pré-validée', 'Annulation demandée', 'Le collaborateur'],
            ['Décider l’annulation', 'Annulation demandée', 'Annulée / Pré-validée', 'L’approbateur'],
            ['Demander un raccourcissement', 'Pré-validée (congé non commencé)', 'Raccourcissement demandé', 'Le collaborateur'],
            ['Décider le raccourcissement', 'Raccourcissement demandé', 'Pré-validée (durée mise à jour)', 'L’approbateur'],
            ['Enregistrer directement', 'Brouillon', 'Pré-validée (sans étape)', 'Un titulaire exempté de pré-validation (responsable, mode confiance)'],
            ['Enregistrer pour un collaborateur', '—', 'Pré-validée (sans étape)', 'Un responsable de son périmètre (Absence d’équipe)'],
            ['Annuler ou raccourcir directement', 'Pré-validée (congé non commencé)', 'Annulée / Pré-validée (durée mise à jour)', 'Le titulaire exempté de pré-validation, sans approbateur'],
            ['Annuler pour un collaborateur', 'Pré-validée (même passée)', 'Annulée', 'Un responsable ou la RH, motif obligatoire'],
          ],
        },
        { kind: 'p', text: 'Les enregistrements et annulations directs passent par les mêmes transitions que le circuit complet (`nextStatus`) : soumission puis pré-validation, demande puis acceptation d’annulation ou de raccourcissement, enchaînées dans la même transaction.' },
        { kind: 'p', text: 'Les statuts actifs — qui occupent le calendrier et le solde : En pré-validation, Pré-validée, Annulation demandée, Raccourcissement demandé. Chaque mutation incrémente la **version** de la demande ; toute décision sur une version périmée est refusée (rechargez avant de décider) — c’est le verrou optimiste.' },
      ],
    },
    {
      id: 'grand-livre',
      title: 'Grand livre des soldes',
      blocks: [
        { kind: 'p', text: 'Un compte = (collaborateur, type, période). Le solde disponible est la **somme signée de transactions immuables** — rien n’est jamais écrasé, chaque écriture porte sa justification et sa date d’effet :' },
        {
          kind: 'table',
          headers: ['Transaction', 'Signe', 'Quand'],
          rows: [
            ['ALLOCATION / ACCRUAL / CARRYOVER / MIGRATION', '+', 'droits (allocation, acquisition mensuelle, report de clôture, reprise historique)'],
            ['RESERVATION', '−', 'à la soumission (si la politique réserve)'],
            ['RESERVATION_RELEASE', '+', 'rejet, annulation, modification demandée, conversion à l’approbation'],
            ['CONSUMPTION', '−', 'à l’approbation (sur la durée recalculée le jour de la décision)'],
            ['RESTITUTION', '+', 'annulation d’une absence approuvée, raccourcissement (part rendue)'],
            ['ADJUSTMENT', '±', 'ajustement validé (manuel admin ou demande du collaborateur approuvée)'],
            ['EXPIRATION', '−', 'clôture annuelle, au-delà du plafond de report'],
          ],
        },
        { kind: 'p', text: 'Cycle nominal : réservation −N à la soumission → à l’approbation, libération +N puis consommation −N. Une demande à cheval sur deux périodes réserve et consomme dans les deux comptes, au prorata des jours réellement décomptés de chaque année. Les restitutions et re-libérations sont **idempotentes par construction** : rejouer un cycle ne double aucune écriture (clé de source unique).' },
        { kind: 'p', text: 'Comptes protégés : **verrouillé** (clôture passée — plus d’écriture hors correction exceptionnelle explicite) et **gelé** (offboarding — solde conservé, plus d’acquisition).' },
      ],
    },
    {
      id: 'politiques',
      title: 'Politiques par type d’absence',
      blocks: [
        { kind: 'p', text: 'Configurables dans Administration → Types & politiques, datées (la plus récente applicable fait foi) :' },
        { kind: 'list', items: [
          'suivi de solde et solde requis pour soumettre ;',
          'découvert autorisé avec plafond ;',
          'réservation à la soumission (recommandé — deux demandes ne peuvent pas dépenser le même jour) ;',
          'délai de prévenance minimal ; durée maximale consécutive ;',
          'seuil déclenchant une validation supplémentaire (n+2 ou administration) ;',
          'plafond de report à la clôture (null = illimité, zéro = aucun report) ;',
          'taux d’acquisition mensuel ;',
          'confidentialité : Public (type visible), Masqué (« Absent »), Sensible (masqué + motif privé facultatif) ;',
          'comptage comme pause planifiée (types publics uniquement).',
        ] },
      ],
    },
    {
      id: 'workflow',
      title: 'Workflow d’approbation',
      blocks: [
        { kind: 'list', items: [
          '**Étape 1** : le responsable hiérarchique du demandeur **et** les responsables des équipes (principale et secondaires actives sur la période), dédupliqués — jamais le demandeur lui-même : personne ne pré-valide sa propre demande dans le circuit (revérifié à la décision). Les seules exceptions sont les enregistrements directs décrits ci-dessous, tracés comme tels.',
          'Sans aucun approbateur utilisable : premier administrateur actif.',
          '**Étape 2** (si durée au-delà du seuil de la politique) : manager du manager, sinon administrateur ; sans second approbateur distinct, l’étape 1 suffit.',
          'Les étapes sont **matérialisées à la soumission** : l’historique conserve le workflow réellement appliqué même si la configuration change ensuite ; une resoumission rend obsolètes les étapes en attente.',
          '**Délégations** : résolution à un seul niveau (jamais de chaîne), jamais vers le demandeur, tracées sur l’étape et dans l’audit.',
          '**Mode confiance** : les demandes du compte passent directement en pré-validée, comptabilité identique, managers alertés à titre informatif.',
          '**Responsables** (permission effective `request.approve.team` ou `request.approve.any`, relue en base au moment d’agir : un refus individuel la retire) : leurs propres congés sont **enregistrés directement, sans pré-validation**, avec les mêmes contrôles de solde, prévenance, durée maximale et couverture. Le formulaire « Poser un congé » l’annonce avant l’envoi. Au-delà du seuil de pré-validation supplémentaire, deux cas : avec `request.approve.any`, le congé reste enregistré directement — contournement annoncé et tracé dans l’audit ; avec `request.approve.team` seule, le contrôle voulu par l’administrateur ne peut être contourné par l’intéressé, son congé suit le circuit normal de validation et l’aperçu de « Poser un congé » l’annonce.',
          '**Annulation et raccourcissement directs** : un titulaire exempté (responsable ou mode confiance) annule ou raccourcit lui-même un congé pré-validé non commencé, sans approbateur — un administrateur seul n’est jamais bloqué. Le solde est restitué exactement (consommation contre-passée compte par compte, puis nouvelle consommation pour un raccourcissement), avec événement, audit et information.',
          '**Information** : le N+1 actif et les responsables d’équipe sont informés, sans action à faire. Sans N+1 actif, les autres administrateurs actifs (`user.manage`) sont informés. Jamais le titulaire lui-même ; une notification par destinataire, idempotente.',
          'À l’approbation finale, la durée est **recalculée** (le calendrier a pu changer) et le grand livre suit ce qu’il contient réellement — jamais l’état courant du type.',
        ] },
      ],
    },
    {
      id: 'saisie-pour-autrui',
      title: 'Saisie pour un collaborateur (Absence d’équipe)',
      blocks: [
        { kind: 'p', text: 'Un responsable enregistre directement, sans pré-validation, un congé ou une absence pour un membre de son périmètre. Le parcours se fait en deux temps : **Vérifier** (aperçu sans écriture) puis **Confirmer** ; la confirmation doit porter exactement la saisie vérifiée, et tout est revérifié dans la transaction d’enregistrement.' },
        { kind: 'list', items: [
          '**Périmètre** : manager direct, responsable de l’équipe principale active ou d’une équipe secondaire dont le rattachement couvre toute la période ; toute l’organisation avec `request.approve.any`. Le même périmètre ouvre la consultation de l’absence enregistrée et son annulation. Les suppléants de règle de continuité n’en font pas partie.',
          '**Permissions** : `request.record.team` suffit pour une absence sans solde (maladie, formation…). Un congé qui débite un solde exige en plus le droit de pré-valider cette personne (`request.approve.team` dans le périmètre, ou `request.approve.any`). Un refus individuel (DENY) l’emporte toujours.',
          '**Prévenance** : jamais bloquante pour une saisie faite par un responsable (tardive ou rétroactive) ; un avertissement est affiché dès l’aperçu et la dérogation est tracée dans l’audit.',
          '**Seuil de pré-validation supplémentaire** : au-delà, la saisie directe exige `request.approve.any` ; sinon elle est refusée avec l’explication de la marche à suivre.',
          '**Toujours bloquants** (sauf maladie et formation sans solde, qui sont des constats) : durée maximale consécutive et couverture en mode bloquant. Pour tout type à solde : solde suffisant, compte non gelé, droits de l’exercice attribués. Un exercice clos reporte le décompte sur le premier exercice ouvert ; l’aperçu l’annonce.',
          '**Aperçu** : les chiffres du solde de la personne ne s’affichent qu’avec `balance.view.team` (ou l’administration des soldes) ; sinon seule la suffisance est indiquée. Les textes parlent de la personne concernée, jamais de « votre solde ».',
          '**Annulation par un responsable ou la RH** : avec les mêmes droits que la saisie, une absence pré-validée peut être annulée, y compris passée (régularisation). Motif obligatoire, transmis au collaborateur ; solde recrédité exactement ; audit `leave_request.cancel_by_manager`.',
        ] },
      ],
    },
    {
      id: 'couverture',
      title: 'Couverture d’équipe',
      blocks: [
        { kind: 'p', text: 'Simulée demi-journée par demi-journée, avant soumission et **re-contrôlée à l’approbation dans la même transaction**. Trois familles de règles, chacune en mode Aucun / Avertissement / Bloquant :' },
        { kind: 'list', items: [
          '**Seuil d’équipe** : minimum de personnes disponibles, en nombre absolu ou en pourcentage de l’effectif planifié du créneau (l’effectif varie matin / après-midi). Bloquant ⇒ soumission refusée avec le message exact.',
          '**Compétences critiques** : détenteurs disponibles restants sous le minimum — « Cette absence laisserait l’équipe sans personne référente pour… ».',
          '**Périodes sensibles** : gels, mises en production, clôtures — mondiales ou par équipe.',
        ] },
        { kind: 'p', text: 'Informations complémentaires : collègues déjà absents sur le créneau le plus tendu, couverture maintenue. Une règle bloquante dans **une seule** des équipes bloque la demande entière ; les avertissements suivent la décision jusqu’à l’approbateur.' },
      ],
    },
    {
      id: 'confidentialite',
      title: 'Fenêtre d’affichage et confidentialité',
      blocks: [
        { kind: 'list', items: [
          'Toute consommation du calendrier (pages, exports ICS, tableaux de bord) passe par la **même fenêtre** calculée côté serveur — vues semaine ancrées sur le jour choisi, autres vues bornées au mois, année civile entière pour la vue Année.',
          'Le type d’une absence masquée ou sensible n’est jamais révélé par la visibilité d’équipe : uniquement par l’absence propre, ou la permission dédiée.',
          'Le motif privé n’est visible que du demandeur et des personnes autorisées ; il n’apparaît ni dans les notifications, ni dans les exports, ni dans les journaux.',
          'Les exports neutralisent l’injection de formules et sont journalisés ; les flux ICS ne contiennent jamais les anniversaires.',
          'La visibilité par rattachement est bornée dans le temps : sur une équipe secondaire, on ne voit que l’intersection de la fenêtre d’affichage et des dates de rattachement.',
        ] },
      ],
    },
    {
      id: 'repos',
      title: 'Repères de repos (pauses)',
      blocks: [
        { kind: 'p', text: 'Un moteur **explicable et factuel** : il ne connaît ni type masqué, ni motif, ni âge, ni performance — seuls les types publics comptant comme pause entrent dans le calcul. Il n’émet **aucun score, aucun classement, aucune décision automatique** ; il produit des constats de planning (dernière coupure significative, prochaine pause approuvée, jours et nombre de coupures à trente / soixante / quatre-vingt-dix jours, forme du planning, solde) assortis d’un niveau de confiance et des règles qui ont parlé. Coupure significative : au moins trois jours posés ; coupure courte : un jour au plus ; les jours non travaillés adjacents s’ajoutent dans la limite d’un plafond.' },
      ],
    },
    {
      id: 'risque',
      title: 'Fenêtres à risque (vue Année)',
      blocks: [
        { kind: 'p', text: 'La vue Année détecte les fenêtres de sous-effectif : un jour est à risque si le ratio d’absents atteint le seuil (ou si la couverture passe sous le minimum), les jours sans créneau travaillé restent neutres, des segments proches fusionnent, les fenêtres trop courtes s’ignorent. La sévérité (haute / moyenne / faible) combine le ratio, la couverture et le chevauchement avec les vacances scolaires. Un **éclairage pour anticiper** — jamais une décision automatique.' },
      ],
    },
    {
      id: 'taches',
      title: 'Tâches planifiées métier',
      blocks: [
        {
          kind: 'table',
          headers: ['Job', 'Ce qu’il fait'],
          rows: [
            ['Acquisition mensuelle', 'Crédite le taux de chaque politique sur les comptes actifs — idempotent par mois (aucun doublon jamais rejoué).'],
            ['Rappels quotidiens', 'Pré-validations, annulations et raccourcissements : relances après deux jours, puis cinq jours avec escalade aux personnes habilitées à décider toute demande. Le délai repart à chaque nouvelle demande et les droits sont revalidés avant livraison. Absence dès demain au relais et aux managers, rappels de moments d’équipe.'],
            ['Clôture annuelle', 'Expiration / report selon plafonds, verrouillage des comptes — doublement idempotent (par exécution et par compte).'],
            ['Sweep d’offboarding', 'Filet nocturne : traite les désactivations non encore passées par l’offboarding complet.'],
            ['Projections', 'Alertes « jours à perdre » et « sans congé prévu » — une notification par mois au plus.'],
          ],
        },
        { kind: 'p', text: 'Tous les jobs visent la production uniquement, sont idempotents, et journalisent leur passage.' },
      ],
    },
  ],
};
