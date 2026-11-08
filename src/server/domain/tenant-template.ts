export interface DefaultLeaveTypeDefinition {
  code: string;
  label: string;
  icon: string;
  color: string;
  description: string;
  requiresBalance: boolean;
  countsAsRest: boolean;
  privacyLevel: 'PUBLIC' | 'MASKED' | 'SENSITIVE';
  sortOrder: number;
}

export const FULL_TIME_SCHEDULE_DAYS = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  working: weekday <= 5,
  morningWorking: weekday <= 5,
  afternoonWorking: weekday <= 5,
}));

export const DEFAULT_LEAVE_TYPES: readonly DefaultLeaveTypeDefinition[] = [
  { code: 'CP', label: 'Congés payés', icon: 'sun', color: '#5457D6', description: 'Congés annuels', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 1 },
  { code: 'RTT', label: 'RTT', icon: 'clock', color: '#0EA5A0', description: 'Réduction du temps de travail', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 2 },
  { code: 'RECUP', label: 'Récupération', icon: 'rotate-ccw', color: '#7C5CE0', description: 'Heures ou jours à récupérer', requiresBalance: true, countsAsRest: true, privacyLevel: 'PUBLIC', sortOrder: 3 },
  { code: 'CSS', label: 'Congé sans solde', icon: 'pause', color: '#8B8FA3', description: 'Absence non rémunérée', requiresBalance: false, countsAsRest: false, privacyLevel: 'PUBLIC', sortOrder: 4 },
  { code: 'MAL', label: 'Maladie', icon: 'heart-pulse', color: '#E05C6E', description: 'Arrêt maladie', requiresBalance: false, countsAsRest: false, privacyLevel: 'SENSITIVE', sortOrder: 5 },
  { code: 'FAM', label: 'Événement familial', icon: 'users', color: '#D68A2E', description: 'Mariage, naissance, deuil…', requiresBalance: false, countsAsRest: false, privacyLevel: 'MASKED', sortOrder: 6 },
  { code: 'FORM', label: 'Formation', icon: 'graduation-cap', color: '#2F7FD0', description: 'Formation professionnelle', requiresBalance: false, countsAsRest: false, privacyLevel: 'PUBLIC', sortOrder: 7 },
  { code: 'AUTRE', label: 'Autre absence', icon: 'circle-ellipsis', color: '#6B7180', description: 'Autre motif', requiresBalance: false, countsAsRest: false, privacyLevel: 'MASKED', sortOrder: 8 },
];

export function defaultLeavePolicy(type: DefaultLeaveTypeDefinition) {
  return {
    name: `Politique ${type.label}`,
    balanceRequired: type.requiresBalance,
    allowNegative: type.code === 'RTT',
    negativeLimit: type.code === 'RTT' ? 1 : 0,
    reserveOnSubmit: type.requiresBalance,
    minimumNoticeDays: type.code === 'CSS' ? 14 : 0,
    maximumConsecutiveDays: type.code === 'RTT' ? 5 : null,
    extraApprovalThresholdDays: type.code === 'CP' ? 10 : null,
    requireComment: false,
  };
}

export const INITIAL_BALANCES: Readonly<Record<string, number>> = {
  CP: 25,
  RTT: 10,
  RECUP: 0,
};

export interface DefaultDailyMessageDefinition {
  text: string;
  origin: string;
  culture: string;
  country: string | null;
  theme: string;
  tone: string;
  author: string | null;
  source: string;
}

/** Opt-in explicite : aucun bandeau n'apparaît avant activation admin. */
export const DEFAULT_DAILY_MESSAGES_ENABLED = false;

/** Socle initial modifiable, copié en base à la création d'un tenant. */
export const DEFAULT_DAILY_MESSAGES: readonly DefaultDailyMessageDefinition[] = [
  { text: 'Petit à petit, l’oiseau fait son nid.', origin: 'Proverbe traditionnel', culture: 'Francophone', country: 'France', theme: 'Persévérance', tone: 'Sagesse', author: null, source: 'Tradition orale' },
  { text: 'Après la pluie, le beau temps.', origin: 'Proverbe traditionnel', culture: 'Francophone', country: 'France', theme: 'Optimisme', tone: 'Sagesse', author: null, source: 'Tradition orale' },
  { text: 'Même les singes tombent des arbres.', origin: 'Proverbe traditionnel', culture: 'Japonaise', country: 'Japon', theme: 'Humilité', tone: 'Sagesse', author: null, source: 'Tradition orale' },
  { text: 'Un voyage de mille lieues commence par un premier pas.', origin: 'Proverbe traditionnel', culture: 'Chinoise', country: 'Chine', theme: 'Élan', tone: 'Sagesse', author: null, source: 'Tradition orale' },
  { text: 'Tous ont une langue, peu ont des oreilles.', origin: 'Proverbe bamiléké', culture: 'Bamiléké', country: 'Cameroun', theme: 'Écoute', tone: 'Sagesse', author: null, source: 'Tradition orale' },
  { text: 'La réunion aurait pu être un e-mail. L’apéro, beaucoup moins.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Équipe', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le café ne résout pas tout. Mais il rend le diagnostic plus poli.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Quotidien', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le télétravail prouve qu’on peut être impeccable en chemise. Pour le reste, le dossier est classé confidentiel.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Télétravail', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'Qui avance sans se presser arrive souvent plus loin.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Francophone', country: 'France', theme: 'Persévérance', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Une porte fermée invite parfois à chercher une fenêtre.', origin: 'Sagesse populaire paraphrasée', culture: 'Francophone', country: 'France', theme: 'Adaptation', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Le bon moment pour commencer était hier ; le suivant, c’est maintenant.', origin: 'Création originale', culture: 'Francophone', country: 'France', theme: 'Élan', tone: 'Motivation', author: 'Tempo', source: 'Création originale' },
  { text: 'À plusieurs, les petites forces deviennent grandes.', origin: 'Sagesse populaire paraphrasée', culture: 'Francophone', country: 'France', theme: 'Coopération', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Mieux vaut regarder où poser le pied que regretter le fossé.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Francophone', country: 'France', theme: 'Prudence', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La pratique transforme l’hésitation en savoir-faire.', origin: 'Création originale', culture: 'Francophone', country: 'France', theme: 'Apprentissage', tone: 'Encouragement', author: 'Tempo', source: 'Création originale' },
  { text: 'Chaque chose trouve son heure, surtout quand on lui en laisse une.', origin: 'Création originale', culture: 'Francophone', country: 'France', theme: 'Patience', tone: 'Réflexion', author: 'Tempo', source: 'Création originale' },
  { text: 'Un mot aimable voyage souvent plus loin que prévu.', origin: 'Sagesse populaire paraphrasée', culture: 'Francophone', country: 'France', theme: 'Bienveillance', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Tomber sept fois n’empêche pas de se relever une huitième.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Japonaise', country: 'Japon', theme: 'Résilience', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Une petite amélioration quotidienne finit par déplacer une montagne.', origin: 'Création originale', culture: 'Japonaise', country: 'Japon', theme: 'Progrès', tone: 'Motivation', author: 'Tempo', source: 'Création originale' },
  { text: 'Le bambou plie dans la tempête et retrouve sa place ensuite.', origin: 'Sagesse populaire paraphrasée', culture: 'Japonaise', country: 'Japon', theme: 'Adaptation', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Avant de remplir une tasse, il faut parfois la vider.', origin: 'Sagesse zen paraphrasée', culture: 'Japonaise', country: 'Japon', theme: 'Ouverture', tone: 'Réflexion', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Le silence bien placé peut répondre mieux qu’un long discours.', origin: 'Sagesse populaire paraphrasée', culture: 'Japonaise', country: 'Japon', theme: 'Écoute', tone: 'Réflexion', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Même le maître garde quelque chose à apprendre.', origin: 'Sagesse populaire paraphrasée', culture: 'Japonaise', country: 'Japon', theme: 'Humilité', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La meilleure récolte commence par une graine bien choisie.', origin: 'Sagesse populaire paraphrasée', culture: 'Chinoise', country: 'Chine', theme: 'Préparation', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Qui déplace une montagne commence par les petites pierres.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Chinoise', country: 'Chine', theme: 'Persévérance', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Un problème clairement nommé est déjà moins lourd.', origin: 'Création originale', culture: 'Chinoise', country: 'Chine', theme: 'Clarté', tone: 'Réflexion', author: 'Tempo', source: 'Création originale' },
  { text: 'L’eau patiente finit par façonner la pierre.', origin: 'Sagesse populaire paraphrasée', culture: 'Chinoise', country: 'Chine', theme: 'Patience', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Qui pose une question hésite un instant ; qui ne la pose jamais hésite plus longtemps.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Chinoise', country: 'Chine', theme: 'Curiosité', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Voir loin n’empêche pas de soigner le pas suivant.', origin: 'Création originale', culture: 'Chinoise', country: 'Chine', theme: 'Vision', tone: 'Encouragement', author: 'Tempo', source: 'Création originale' },
  { text: 'Un seul doigt ne ramasse pas toute la farine.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Camerounaise', country: 'Cameroun', theme: 'Coopération', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Une parole blessante court plus vite que celui qui voudrait la rattraper.', origin: 'Sagesse beti paraphrasée', culture: 'Beti', country: 'Cameroun', theme: 'Respect', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Celui qui prépare plusieurs pistes ne rentre pas toujours les mains vides.', origin: 'Sagesse bamoun paraphrasée', culture: 'Bamoun', country: 'Cameroun', theme: 'Préparation', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Quand le chemin revient deux fois au même arbre, il est temps de revoir la direction.', origin: 'Sagesse beti paraphrasée', culture: 'Beti', country: 'Cameroun', theme: 'Orientation', tone: 'Réflexion', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La main qui partage rend la table plus grande.', origin: 'Création originale', culture: 'Afrique centrale', country: 'Cameroun', theme: 'Partage', tone: 'Chaleureux', author: 'Tempo', source: 'Création originale' },
  { text: 'Tous parlent ; l’écoute reste le vrai talent.', origin: 'Sagesse bamiléké paraphrasée', culture: 'Bamiléké', country: 'Cameroun', theme: 'Écoute', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Goutte après goutte, le récipient finit par se remplir.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Indienne', country: 'Inde', theme: 'Persévérance', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La patience ouvre des portes que la force laisse fermées.', origin: 'Sagesse populaire paraphrasée', culture: 'Indienne', country: 'Inde', theme: 'Patience', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'L’arbre chargé de fruits incline davantage ses branches.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Indienne', country: 'Inde', theme: 'Humilité', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Une lampe peut en allumer mille sans perdre sa lumière.', origin: 'Sagesse bouddhiste paraphrasée', culture: 'Bouddhiste', country: null, theme: 'Transmission', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La patience garde la clé du soulagement.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Arabe', country: null, theme: 'Patience', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Demande conseil à l’expérience avant de demander la route à la vitesse.', origin: 'Création originale', culture: 'Maghrébine', country: 'Maroc', theme: 'Expérience', tone: 'Réflexion', author: 'Tempo', source: 'Création originale' },
  { text: 'Une main seule ne peut pas applaudir.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Maghrébine', country: 'Maroc', theme: 'Coopération', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Un voisin proche aide parfois plus vite qu’un parent lointain.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Maghrébine', country: 'Algérie', theme: 'Entraide', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Un sourire offert ne coûte rien et change pourtant la pièce.', origin: 'Création originale', culture: 'Arabe', country: null, theme: 'Bienveillance', tone: 'Chaleureux', author: 'Tempo', source: 'Création originale' },
  { text: 'Qui va doucement avance sûrement et plus longtemps.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Italienne', country: 'Italie', theme: 'Régularité', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Face au mauvais temps, garder un visage ouvert aide déjà.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Espagnole', country: 'Espagne', theme: 'Optimisme', tone: 'Encouragement', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'La répétition transforme peu à peu l’effort en maîtrise.', origin: 'Proverbe traditionnel paraphrasé', culture: 'Allemande', country: 'Allemagne', theme: 'Apprentissage', tone: 'Sagesse', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Un rire partagé raccourcit les longues journées.', origin: 'Sagesse populaire paraphrasée', culture: 'Irlandaise', country: 'Irlande', theme: 'Bonne humeur', tone: 'Chaleureux', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Une société grandit quand elle plante des arbres pour les suivants.', origin: 'Sagesse populaire paraphrasée', culture: 'Grecque', country: 'Grèce', theme: 'Transmission', tone: 'Réflexion', author: null, source: 'Tradition orale paraphrasée' },
  { text: 'Chaque marée finit par changer.', origin: 'Création originale', culture: 'Portugaise', country: 'Portugal', theme: 'Espoir', tone: 'Poétique', author: 'Tempo', source: 'Création originale' },
  { text: 'La joie partagée trouve toujours plus de place.', origin: 'Création originale', culture: 'Brésilienne', country: 'Brésil', theme: 'Bonne humeur', tone: 'Chaleureux', author: 'Tempo', source: 'Création originale' },
  { text: 'On avance mieux quand chacun apporte sa couleur.', origin: 'Création originale', culture: 'Mexicaine', country: 'Mexique', theme: 'Diversité', tone: 'Encouragement', author: 'Tempo', source: 'Création originale' },
  { text: 'Ce n’est pas le froid qui décide de la chaleur d’une équipe.', origin: 'Création originale', culture: 'Québécoise', country: 'Canada', theme: 'Équipe', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le sommet se gagne pas après pas, jamais par raccourci.', origin: 'Création originale', culture: 'Andine', country: 'Pérou', theme: 'Persévérance', tone: 'Motivation', author: 'Tempo', source: 'Création originale' },
  { text: 'Un bon plan laisse toujours une place à l’imprévu.', origin: 'Création originale', culture: 'Universelle', country: null, theme: 'Organisation', tone: 'Réflexion', author: 'Tempo', source: 'Création originale' },
  { text: 'Une bonne réunion se reconnaît à ce qu’elle finit avant la suivante.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Réunion', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le bouton « répondre à tous » mérite parfois une nuit de réflexion.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Communication', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le planning n’a pas d’émotions, mais il apprécie qu’on le prévienne.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Organisation', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le café prépare le terrain ; l’équipe fait le reste.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Équipe', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Un problème partagé devient au minimum un problème mieux documenté.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Coopération', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le vendredi n’est pas une méthode de gestion de projet.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Projet', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'La meilleure notification est parfois celle qu’on n’a pas besoin d’envoyer.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Concentration', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Un tableau clair évite beaucoup de romans en messagerie.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Clarté', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Le mot « urgent » gagne à rester une ressource rare.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Priorités', tone: 'Humour', author: 'Tempo', source: 'Création originale' },
  { text: 'Les bonnes idées arrivent souvent après que quelqu’un a osé poser la question.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Curiosité', tone: 'Encouragement', author: 'Tempo', source: 'Création originale' },
  { text: 'L’âge adulte, c’est déplacer une réunion pour pouvoir en déplacer une autre.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Réunion', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'Le professionnalisme, c’est couper le micro avant le commentaire spontané.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Visioconférence', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'On reconnaît l’expérience à la vitesse du clic sur « quitter la réunion ».', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Visioconférence', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'Sous la ligne de la webcam, le dress code devient une affaire privée.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Télétravail', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'Après 18 heures, certaines décisions gagnent à être accompagnées d’olives.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Convivialité', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'L’apéro ne remplace pas le compte rendu ; il améliore parfois sa relecture.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Convivialité', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'La maturité consiste à sauvegarder avant de dire : « ça devrait marcher ».', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Expérience', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
  { text: 'Un mot de passe fort ne protège pas des messages envoyés trop tard.', origin: 'Création originale', culture: 'Bureau', country: null, theme: 'Communication', tone: 'Humour adulte', author: 'Tempo', source: 'Création originale' },
];
