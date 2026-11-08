-- Enrichissement non destructif du catalogue de démarrage. Chaque texte est
-- une paraphrase de sagesse populaire ou une création originale. Les clés
-- stables et le contrôle sur le texte rendent ce backfill idempotent, tout en
-- préservant les messages déjà créés ou modifiés par les utilisateurs.
INSERT INTO "DailyMessage" (
  "id", "organizationId", "text", "origin", "culture", "country",
  "theme", "tone", "mature", "active", "author", "source",
  "createdAt", "updatedAt"
)
SELECT
  CONCAT(
    'daily_library_',
    MD5(org.id || ':library:' || seed.library_key)
  ),
  org.id,
  seed.text,
  seed.origin,
  seed.culture,
  seed.country,
  seed.theme,
  seed.tone,
  seed.mature,
  TRUE,
  seed.author,
  seed.source,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Organization" org
CROSS JOIN (
  VALUES
    (9, 'fr_patience', 'Qui avance sans se presser arrive souvent plus loin.', 'Proverbe traditionnel paraphrasé', 'Francophone', 'France', 'Persévérance', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (10, 'fr_opportunity', 'Une porte fermée invite parfois à chercher une fenêtre.', 'Sagesse populaire paraphrasée', 'Francophone', 'France', 'Adaptation', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (11, 'fr_start_now', 'Le bon moment pour commencer était hier ; le suivant, c’est maintenant.', 'Création originale', 'Francophone', 'France', 'Élan', 'Motivation', FALSE, 'Tempo', 'Création originale'),
    (12, 'fr_union', 'À plusieurs, les petites forces deviennent grandes.', 'Sagesse populaire paraphrasée', 'Francophone', 'France', 'Coopération', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (13, 'fr_prudence', 'Mieux vaut regarder où poser le pied que regretter le fossé.', 'Proverbe traditionnel paraphrasé', 'Francophone', 'France', 'Prudence', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (14, 'fr_practice', 'La pratique transforme l’hésitation en savoir-faire.', 'Création originale', 'Francophone', 'France', 'Apprentissage', 'Encouragement', FALSE, 'Tempo', 'Création originale'),
    (15, 'fr_time', 'Chaque chose trouve son heure, surtout quand on lui en laisse une.', 'Création originale', 'Francophone', 'France', 'Patience', 'Réflexion', FALSE, 'Tempo', 'Création originale'),
    (16, 'fr_kindness', 'Un mot aimable voyage souvent plus loin que prévu.', 'Sagesse populaire paraphrasée', 'Francophone', 'France', 'Bienveillance', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (17, 'jp_stand_up', 'Tomber sept fois n’empêche pas de se relever une huitième.', 'Proverbe traditionnel paraphrasé', 'Japonaise', 'Japon', 'Résilience', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (18, 'jp_small_progress', 'Une petite amélioration quotidienne finit par déplacer une montagne.', 'Création originale', 'Japonaise', 'Japon', 'Progrès', 'Motivation', FALSE, 'Tempo', 'Création originale'),
    (19, 'jp_bamboo', 'Le bambou plie dans la tempête et retrouve sa place ensuite.', 'Sagesse populaire paraphrasée', 'Japonaise', 'Japon', 'Adaptation', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (20, 'jp_empty_cup', 'Avant de remplir une tasse, il faut parfois la vider.', 'Sagesse zen paraphrasée', 'Japonaise', 'Japon', 'Ouverture', 'Réflexion', FALSE, NULL, 'Tradition orale paraphrasée'),
    (21, 'jp_silence', 'Le silence bien placé peut répondre mieux qu’un long discours.', 'Sagesse populaire paraphrasée', 'Japonaise', 'Japon', 'Écoute', 'Réflexion', FALSE, NULL, 'Tradition orale paraphrasée'),
    (22, 'jp_master_learns', 'Même le maître garde quelque chose à apprendre.', 'Sagesse populaire paraphrasée', 'Japonaise', 'Japon', 'Humilité', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (23, 'cn_seed', 'La meilleure récolte commence par une graine bien choisie.', 'Sagesse populaire paraphrasée', 'Chinoise', 'Chine', 'Préparation', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (24, 'cn_small_stones', 'Qui déplace une montagne commence par les petites pierres.', 'Proverbe traditionnel paraphrasé', 'Chinoise', 'Chine', 'Persévérance', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (25, 'cn_name_problem', 'Un problème clairement nommé est déjà moins lourd.', 'Création originale', 'Chinoise', 'Chine', 'Clarté', 'Réflexion', FALSE, 'Tempo', 'Création originale'),
    (26, 'cn_water_stone', 'L’eau patiente finit par façonner la pierre.', 'Sagesse populaire paraphrasée', 'Chinoise', 'Chine', 'Patience', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (27, 'cn_question', 'Qui pose une question hésite un instant ; qui ne la pose jamais hésite plus longtemps.', 'Proverbe traditionnel paraphrasé', 'Chinoise', 'Chine', 'Curiosité', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (28, 'cn_next_step', 'Voir loin n’empêche pas de soigner le pas suivant.', 'Création originale', 'Chinoise', 'Chine', 'Vision', 'Encouragement', FALSE, 'Tempo', 'Création originale'),
    (29, 'cm_flour', 'Un seul doigt ne ramasse pas toute la farine.', 'Proverbe traditionnel paraphrasé', 'Camerounaise', 'Cameroun', 'Coopération', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (30, 'cm_hurtful_word', 'Une parole blessante court plus vite que celui qui voudrait la rattraper.', 'Sagesse beti paraphrasée', 'Beti', 'Cameroun', 'Respect', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (31, 'cm_many_traps', 'Celui qui prépare plusieurs pistes ne rentre pas toujours les mains vides.', 'Sagesse bamoun paraphrasée', 'Bamoun', 'Cameroun', 'Préparation', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (32, 'cm_same_tree', 'Quand le chemin revient deux fois au même arbre, il est temps de revoir la direction.', 'Sagesse beti paraphrasée', 'Beti', 'Cameroun', 'Orientation', 'Réflexion', FALSE, NULL, 'Tradition orale paraphrasée'),
    (33, 'cm_shared_table', 'La main qui partage rend la table plus grande.', 'Création originale', 'Afrique centrale', 'Cameroun', 'Partage', 'Chaleureux', FALSE, 'Tempo', 'Création originale'),
    (34, 'cm_listening', 'Tous parlent ; l’écoute reste le vrai talent.', 'Sagesse bamiléké paraphrasée', 'Bamiléké', 'Cameroun', 'Écoute', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (35, 'in_drops', 'Goutte après goutte, le récipient finit par se remplir.', 'Proverbe traditionnel paraphrasé', 'Indienne', 'Inde', 'Persévérance', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (36, 'in_patience_door', 'La patience ouvre des portes que la force laisse fermées.', 'Sagesse populaire paraphrasée', 'Indienne', 'Inde', 'Patience', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (37, 'in_fruit_tree', 'L’arbre chargé de fruits incline davantage ses branches.', 'Proverbe traditionnel paraphrasé', 'Indienne', 'Inde', 'Humilité', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (38, 'in_lamp', 'Une lampe peut en allumer mille sans perdre sa lumière.', 'Sagesse bouddhiste paraphrasée', 'Bouddhiste', NULL, 'Transmission', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (39, 'ar_patience_key', 'La patience garde la clé du soulagement.', 'Proverbe traditionnel paraphrasé', 'Arabe', NULL, 'Patience', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (40, 'ma_experience', 'Demande conseil à l’expérience avant de demander la route à la vitesse.', 'Création originale', 'Maghrébine', 'Maroc', 'Expérience', 'Réflexion', FALSE, 'Tempo', 'Création originale'),
    (41, 'ma_one_hand', 'Une main seule ne peut pas applaudir.', 'Proverbe traditionnel paraphrasé', 'Maghrébine', 'Maroc', 'Coopération', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (42, 'dz_neighbor', 'Un voisin proche aide parfois plus vite qu’un parent lointain.', 'Proverbe traditionnel paraphrasé', 'Maghrébine', 'Algérie', 'Entraide', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (43, 'ar_smile', 'Un sourire offert ne coûte rien et change pourtant la pièce.', 'Création originale', 'Arabe', NULL, 'Bienveillance', 'Chaleureux', FALSE, 'Tempo', 'Création originale'),
    (44, 'it_slowly', 'Qui va doucement avance sûrement et plus longtemps.', 'Proverbe traditionnel paraphrasé', 'Italienne', 'Italie', 'Régularité', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (45, 'es_bad_weather', 'Face au mauvais temps, garder un visage ouvert aide déjà.', 'Proverbe traditionnel paraphrasé', 'Espagnole', 'Espagne', 'Optimisme', 'Encouragement', FALSE, NULL, 'Tradition orale paraphrasée'),
    (46, 'de_practice', 'La répétition transforme peu à peu l’effort en maîtrise.', 'Proverbe traditionnel paraphrasé', 'Allemande', 'Allemagne', 'Apprentissage', 'Sagesse', FALSE, NULL, 'Tradition orale paraphrasée'),
    (47, 'ie_laughter', 'Un rire partagé raccourcit les longues journées.', 'Sagesse populaire paraphrasée', 'Irlandaise', 'Irlande', 'Bonne humeur', 'Chaleureux', FALSE, NULL, 'Tradition orale paraphrasée'),
    (48, 'gr_trees', 'Une société grandit quand elle plante des arbres pour les suivants.', 'Sagesse populaire paraphrasée', 'Grecque', 'Grèce', 'Transmission', 'Réflexion', FALSE, NULL, 'Tradition orale paraphrasée'),
    (49, 'pt_tide', 'Chaque marée finit par changer.', 'Création originale', 'Portugaise', 'Portugal', 'Espoir', 'Poétique', FALSE, 'Tempo', 'Création originale'),
    (50, 'br_shared_joy', 'La joie partagée trouve toujours plus de place.', 'Création originale', 'Brésilienne', 'Brésil', 'Bonne humeur', 'Chaleureux', FALSE, 'Tempo', 'Création originale'),
    (51, 'mx_colors', 'On avance mieux quand chacun apporte sa couleur.', 'Création originale', 'Mexicaine', 'Mexique', 'Diversité', 'Encouragement', FALSE, 'Tempo', 'Création originale'),
    (52, 'ca_warm_team', 'Ce n’est pas le froid qui décide de la chaleur d’une équipe.', 'Création originale', 'Québécoise', 'Canada', 'Équipe', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (53, 'pe_summit', 'Le sommet se gagne pas après pas, jamais par raccourci.', 'Création originale', 'Andine', 'Pérou', 'Persévérance', 'Motivation', FALSE, 'Tempo', 'Création originale'),
    (54, 'un_plan', 'Un bon plan laisse toujours une place à l’imprévu.', 'Création originale', 'Universelle', NULL, 'Organisation', 'Réflexion', FALSE, 'Tempo', 'Création originale'),
    (55, 'work_short_meeting', 'Une bonne réunion se reconnaît à ce qu’elle finit avant la suivante.', 'Création originale', 'Bureau', NULL, 'Réunion', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (56, 'work_reply_all', 'Le bouton « répondre à tous » mérite parfois une nuit de réflexion.', 'Création originale', 'Bureau', NULL, 'Communication', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (57, 'work_planning', 'Le planning n’a pas d’émotions, mais il apprécie qu’on le prévienne.', 'Création originale', 'Bureau', NULL, 'Organisation', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (58, 'work_coffee', 'Le café prépare le terrain ; l’équipe fait le reste.', 'Création originale', 'Bureau', NULL, 'Équipe', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (59, 'work_documented', 'Un problème partagé devient au minimum un problème mieux documenté.', 'Création originale', 'Bureau', NULL, 'Coopération', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (60, 'work_friday', 'Le vendredi n’est pas une méthode de gestion de projet.', 'Création originale', 'Bureau', NULL, 'Projet', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (61, 'work_notification', 'La meilleure notification est parfois celle qu’on n’a pas besoin d’envoyer.', 'Création originale', 'Bureau', NULL, 'Concentration', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (62, 'work_clear_board', 'Un tableau clair évite beaucoup de romans en messagerie.', 'Création originale', 'Bureau', NULL, 'Clarté', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (63, 'work_urgent', 'Le mot « urgent » gagne à rester une ressource rare.', 'Création originale', 'Bureau', NULL, 'Priorités', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (64, 'work_question', 'Les bonnes idées arrivent souvent après que quelqu’un a osé poser la question.', 'Création originale', 'Bureau', NULL, 'Curiosité', 'Encouragement', FALSE, 'Tempo', 'Création originale'),
    (65, 'mature_calendar', 'L’âge adulte, c’est déplacer une réunion pour pouvoir en déplacer une autre.', 'Création originale', 'Bureau', NULL, 'Réunion', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (66, 'mature_microphone', 'Le professionnalisme, c’est couper le micro avant le commentaire spontané.', 'Création originale', 'Bureau', NULL, 'Visioconférence', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (67, 'mature_leave_call', 'On reconnaît l’expérience à la vitesse du clic sur « quitter la réunion ».', 'Création originale', 'Bureau', NULL, 'Visioconférence', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (68, 'mature_dress_code', 'Sous la ligne de la webcam, le dress code devient une affaire privée.', 'Création originale', 'Bureau', NULL, 'Télétravail', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (69, 'mature_olives', 'Après 18 heures, certaines décisions gagnent à être accompagnées d’olives.', 'Création originale', 'Bureau', NULL, 'Convivialité', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (70, 'mature_aperitif', 'L’apéro ne remplace pas le compte rendu ; il améliore parfois sa relecture.', 'Création originale', 'Bureau', NULL, 'Convivialité', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (71, 'mature_backup', 'La maturité consiste à sauvegarder avant de dire : « ça devrait marcher ».', 'Création originale', 'Bureau', NULL, 'Expérience', 'Humour adulte', TRUE, 'Tempo', 'Création originale'),
    (72, 'mature_late_message', 'Un mot de passe fort ne protège pas des messages envoyés trop tard.', 'Création originale', 'Bureau', NULL, 'Communication', 'Humour adulte', TRUE, 'Tempo', 'Création originale')
) AS seed(
  position, library_key, text, origin, culture, country,
  theme, tone, mature, author, source
)
WHERE NOT EXISTS (
  SELECT 1
  FROM "DailyMessage" existing
  WHERE existing."organizationId" = org.id
    AND LOWER(BTRIM(existing.text)) = LOWER(BTRIM(seed.text))
)
ON CONFLICT ("id") DO NOTHING;
