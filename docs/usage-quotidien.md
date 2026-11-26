# Tempo : le quotidien de l’équipe

Décision produit du 6 septembre 2026 : Excel sert à la reprise initiale, puis
est abandonné. Les outils d’import et de vérification ponctuelle restent dans
Administration → Données. L’import crée des utilisateurs depuis un classeur
Excel (.xlsx) ; la vérification XLSX ne crée pas de congés ni de soldes.

## Accueil

Le bloc « À faire », indépendant des widgets masquables, rassemble les demandes
personnelles à revoir et les confirmations de relais réellement attendues.
Les demandes à revoir ne dépendent pas de l’année affichée dans Mes congés.
Le relais voit uniquement le nom du collègue et les dates avant d’ouvrir la
passation volontairement partagée. Les sollicitations valables sont filtrées
avant la limite d’affichage, avec un total complet.

## Décisions

Pilotage et Pré-validations partagent la même file : absences, annulations,
raccourcissements et corrections de solde. Les compteurs sont calculés à partir
des lignes autorisées ; filtres par type et urgence disponibles. Les périodes
terminées sont distinguées des absences en cours. Le détail présente l’accord
réel du relais, indépendamment de la décision d’absence.

## Compétences

Le pilotage signale les compétences critiques à sécuriser sur 14 jours, matin
et après-midi, même si le nombre de présents respecte le seuil d’effectif.
La veille réutilise horaires, jours fériés et rattachements datés. Elle applique
le minimum d’une compétence une fois sur l’union des équipes visibles, sans
compter plusieurs fois une personne appartenant à plusieurs équipes.

Seules les compétences actives de criticité 3, règle WARN/BLOCK et minimum
positif, affectées à des personnes du périmètre sont évaluées. Une compétence
sans détenteur connu dans ce périmètre n’est pas évaluée. Les détenteurs extérieurs
ne sont pas supposés disponibles. Les déficits confirmés se distinguent de ceux
qui dépendent encore des demandes en attente. Cette veille n’ajoute aucune règle
bloquante et ne modifie aucune donnée métier à la lecture.
