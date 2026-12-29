# Tempo • Fiche de mise en service

Une fiche par instance. Conserver les preuves dans l’outil d’exploitation du site. Ne joindre aucun identifiant sensible, journal brut ni donnée personnelle.

| Repère | À compléter |
|---|---|
| Date, heure et fuseau | |
| Environnement et nom du site | |
| Équipe d’exploitation et référence de changement | |
| Registre et digest de l’image importée | |
| Serveur PostgreSQL, version et base | |
| Identifiant du volume et politique de conservation | |
| Dernier point de reprise et durée de restauration mesurée | |

## Avant d’ouvrir

- [ ] Les sommes de contrôle de l’archive et des fichiers correspondent.
- [ ] Le bon environnement est sélectionné. Les noms de bases, les rôles et les volumes sont distincts.
- [ ] Le web et les traitements ne reçoivent ni accès de migration ni code initial.
- [ ] La migration est terminée. Le contrôle `site/recette.sql` ne signale aucune migration inachevée.
- [ ] Le frontal est le seul point d’entrée. La base et le port applicatif sont privés.
- [ ] La chaîne du certificat est reconnue et les quatre tests de `tempo services verify` sont positifs.
- [ ] Les chemins réservés sont bloqués sur le frontal pour toutes les méthodes HTTP.
- [ ] L’administrateur se connecte et l’assistant est fermé. Le code initial est retiré.
- [ ] Un avatar de recette existe encore après remplacement du conteneur.
- [ ] En production, un seul ordonnanceur gère les dix tâches disponibles. Neuf sont automatisées par défaut. La recharge reste désactivée sauf activation explicite. Les trois traitements fréquents ont réussi.
- [ ] Le relais SMTP est testé ou la désactivation des courriels est acceptée.
- [ ] Sauvegarde, alerte en cas d’échec et restauration sur copie sont opérationnelles.

## Après une mise à jour

- [ ] Les identifiants des images correspondent au manifeste fourni. Les tâches et le web utilisent la même livraison.
- [ ] Les utilisateurs existants retrouvent leurs fichiers et leur périmètre. La configuration initiale reste fermée.
- [ ] Les dates et les noms restent lisibles sur mobile et sur ordinateur. Une sélection de demi-journées reste correcte après défilement.
- [ ] Le retour applicatif a été répété sur une copie avec le schéma cible. La version précédente et son point de reprise sont conservés.

## Décision de mise en service

Consigner le responsable, la date d’ouverture, le traitement des écarts et la procédure de repli. Après la première journée puis après la première échéance mensuelle, vérifier les traitements restants dans `site/recette.sql`. Une tâche mensuelle n’a pas d’historique avant son premier passage.
