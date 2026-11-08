# Données de demandes pour rapprochement

Le bouton **Données complètes pour rapprochement (.csv)** est disponible dans
**Mes congés → Exporter mes demandes** et dans **Administration → Exports**.
Il produit une photographie des demandes pour comparer une feuille Excel à Tempo.
Il ne modifie aucune demande et ne déclenche aucun import. Les exports réussis
sont journalisés. Le CSV habituel reste le format par défaut ; le calendrier
Excel SAUGE existant conserve son format et ses droits.

## Format `tempo.requests.v1`

Une ligne représente une demande, identifiée par `request_id`. Tous les statuts
sont présents, y compris brouillons, demandes refusées et annulées. Les motifs
privés, commentaires publics et notes de relais sont exclus de ce format.
Les noms et adresses email servent au rapprochement humain ; les identifiants
stables constituent les clés, car les noms et adresses peuvent changer.

| Colonne | Valeur |
|---|---|
| `format_version` | Toujours `tempo.requests.v1`. |
| `request_id` | Identifiant stable de la demande Tempo. |
| `user_id` | Identifiant stable du collaborateur Tempo. |
| `user_email` | Adresse actuelle du collaborateur. |
| `user_first_name` | Prénom actuel. |
| `user_last_name` | Nom actuel. |
| `leave_type_code` | Code du type de congé dans l’organisation. |
| `start_date` | Date civile de début, texte `YYYY-MM-DD`. |
| `start_part` | `FULL`, `MORNING` ou `AFTERNOON`. |
| `end_date` | Date civile de fin, texte `YYYY-MM-DD`. |
| `end_part` | `FULL`, `MORNING` ou `AFTERNOON`. |
| `charged_days` | Quantité réellement décomptée, en jours, point décimal : `0.5`, `1`, `1.5`… |
| `status` | Code de statut Tempo, conservé sans traduction. |
| `request_version` | Version entière de la demande lors de la lecture. |
| `submitted_at_utc` | Instant ISO 8601 UTC ou cellule vide si jamais soumise. |
| `updated_at_utc` | Instant ISO 8601 UTC de dernière modification. |

Les dates de congé ne sont jamais converties en fuseau horaire. Une demi-journée
isolée utilise la même date et la même partie (`MORNING` ou `AFTERNOON`) aux deux
extrémités. Pour plusieurs jours, `AFTERNOON` au début retire le premier matin,
et `MORNING` à la fin retire le dernier après-midi ; `FULL` conserve l’extrémité.
La quantité décomptée tient compte des règles métier : ne pas la recalculer
simplement à partir du nombre de cases colorées d’un calendrier.

## Lecture CSV et sécurité des cellules

Le fichier utilise UTF-8 avec BOM, le séparateur point-virgule, des fins de ligne
CRLF et des guillemets doubles pour citer les cellules contenant un séparateur,
une nouvelle ligne ou un guillemet. Les guillemets internes sont doublés.

Avant la sérialisation CSV, une apostrophe est ajoutée aux valeurs commençant par
une apostrophe, un marqueur de formule (`=`, `+`, `-`, `@`), une tabulation ou une
nouvelle ligne, ainsi qu’aux formules précédées d’espaces. Cela neutralise leur
interprétation comme formule tout en permettant de conserver le texte exact.
Après une véritable lecture CSV, enlever **exactement une** apostrophe initiale
de chaque valeur qui en porte une. Une apostrophe présente dans la donnée
d’origine est doublée à l’écriture et reste donc présente après ce décodage.
Ne pas appliquer ce décodage au CSV habituel, dont le format historique diffère.

Pour une lecture dans Excel, utiliser l’import de données texte/CSV, choisir le
point-virgule et traiter les colonnes comme du **texte** afin de conserver les
identifiants, dates et codes. Une ouverture directe suivie d’un réenregistrement
peut reformater les dates ou les nombres : conserver le fichier original pour
un rapprochement exact. Ne pas transformer les textes décodés en formules.

Les helpers partagés sont `REQUEST_INTERCHANGE_COLUMNS`,
`requestInterchangeRecord()` et `buildRequestsInterchangeCsv()` dans
`src/server/domain/request-interchange.ts`, et `encodeInteropCsvValue()` /
`decodeInteropCsvValue()` dans `src/lib/csv.ts`.

## API, droits, période et exhaustivité

- `GET /api/v1/exports/demandes` : CSV personnel habituel, inchangé par défaut.
- `GET /api/v1/exports/demandes?format=interop-v1` : toutes ses demandes au format complet.
- Ajouter `scope=org` nécessite la permission `export.all` ; la lecture reste
  strictement bornée à l’organisation de l’acteur, même superadministrateur.
- `du=2030-01-01&au=2030-12-31` filtre le **début civil** des demandes, bornes
  inclusives. Chaque borne est facultative. Sans filtre, toutes les dates sont
  prises en compte. Une demande commençant avant `du` et finissant après `du`
  n’est donc pas incluse. `annee=2030` conserve ce même comportement historique.
- Si `annee` et les bornes sont présents, leur intersection s’applique. Une date
  invalide, une période inversée ou une intersection vide reçoit HTTP 400.
- Au-delà de 10 000 demandes, HTTP **413** avec le code `export_too_large` refuse
  tout téléchargement. La requête lit au maximum 10 001 lignes pour détecter le
  dépassement ; elle ne renvoie jamais une première tranche présentée comme un
  export complet. Réduire les dates puis recommencer. Une période sans résultat
  renvoie un CSV avec son en-tête.

Le journal d’audit applique la même limite explicite et les mêmes bornes `du` /
`au`, sur des journées **UTC** complètes ; sa permission reste `audit.view`.
Le CSV de soldes existant n’avait pas de troncature à 10 000 lignes : il conserve
l’ensemble des soldes correspondant à sa période et à son périmètre habituels.
Les téléchargements CSV renvoient `Cache-Control: no-store`.

## Correspondance avec le calendrier Excel SAUGE

`GET /api/v1/exports/calendrier-sauge?annee=2030` reste le classeur annuel visuel
existant. Il suit les permissions de calendrier, les collaborateurs actifs et
les équipes accessibles. Il affiche les absences `APPROVED`,
`CANCELLATION_PENDING` et `SHORTEN_PENDING` qui **recoupent** l’année choisie.

| Donnée du CSV complet | Représentation SAUGE et limite |
|---|---|
| `user_id`, nom et prénom | Ligne nominative du planning ; les noms affichés ne constituent pas une clé unique. |
| Dates et parties | Cases matin/après-midi sur le calendrier de l’année ; une demande interannuelle est coupée visuellement à l’année. |
| `request_id`, version | Non conservés dans les cases colorées. Deux demandes adjacentes ne peuvent pas toujours être distinguées. |
| `leave_type_code`, statut précis | Non conservés dans le marquage générique des absences. |
| `charged_days` | Non déductible de façon fiable des cases colorées. |

Le CSV complet fournit donc les clés et informations détaillées nécessaires à
un rapprochement réversible de données exportées. Le classeur SAUGE garde sa
fonction de planning lisible ; son marquage seul ne permet pas de reconstruire
les demandes, leur type, leur version ou leurs règles de décompte.

Les nouveaux exports SAUGE inscrivent les en-têtes mensuels au premier jour
civil en UTC, indépendamment du fuseau du serveur. Certains anciens classeurs
produits hors UTC peuvent avoir enregistré la veille du mois : le rapprochement
ne devine pas leur correction. Si aucun bloc mensuel n’est reconnu, réexporter
le planning depuis Tempo ou préparer une copie dont les dates sont explicites.
