# Vérifier un ancien planning Excel

## Outils ponctuels dans l’administration

**Administration → Données** regroupe l’**Import utilisateurs (Excel)**,
l’**Import du planning (Excel)** et la vérification d’un ancien planning Excel.
L’import d’utilisateurs crée des comptes à partir d’une liste de personnes dans
un classeur Excel (.xlsx), avec aperçu avant application ; il ne reprend ni les
absences ni les soldes. Il nécessite les permissions `user.manage` et
`role.manage`. Les comptes déjà présents sont ignorés. L’import du planning
(section suivante) reprend les personnes et les absences d’un planning.

### Classeur attendu par l’import

- Une feuille porte les colonnes **email**, **prénom**, **nom**, et au besoin
  **équipe**, **manager** (email du responsable) et **rôle** (Employé,
  Manager, Administration ou Auditeur). Les titres usuels sont reconnus
  (« Adresse e-mail », « Nom de famille », « Service », « Responsable »,
  « Profil »…), dans n’importe quel ordre.
- La ligne des titres peut se trouver sous quelques lignes de titre ou de date
  d’export (vingt premières lignes). La première feuille visible qui porte ces
  titres est lue ; les autres feuilles et les feuilles masquées sont ignorées.
- Seules les valeurs comptent : couleurs et mise en forme sont ignorées, une
  adresse en lien hypertexte donne son texte, une cellule calculée donne la
  valeur enregistrée par Excel. Aucune formule n’est exécutée.
- Les problèmes sont signalés avec le numéro de ligne d’Excel ; tant qu’il en
  reste un, rien n’est créé.
- Bornes : 2 Mo, 12 feuilles, 2 500 lignes et 128 colonnes par feuille.
  Un `.xls`, `.xlsm` ou `.ods` est refusé avec la marche à suivre (enregistrer
  en « Classeur Excel (.xlsx) ») ; un CSV reste accepté.

Le **modèle Excel** téléchargeable depuis l’écran porte les titres attendus et
une feuille d’aide. Chaque compte créé reçoit un mot de passe provisoire,
affiché une seule fois, qu’il doit remplacer à sa première connexion.

## Import du planning (Excel) — reprise initiale

L’écran **Import du planning (Excel)** (`/admin/import-planning`) reprend, une
fois, les personnes et les absences d’un planning tenu sous Excel ; ensuite, les
absences se posent et se valident dans Tempo. Il nécessite `user.manage`,
`role.manage` et `request.approve.any`, revérifiés au moment d’enregistrer.

- **Format** : blocs mensuels (format SAUGE, y compris le classeur exporté par
  Tempo). Pour chaque mois, une ligne d’en-tête porte le mois en colonne A (date
  Excel ou texte « Janvier 2026 ») et les jours 1, 2… en B, D…, chacun sur deux
  colonnes (matin, après-midi) ; puis une ligne par personne, son nom en colonne A.
  Une année absente des en-têtes est lue dans le nom de la feuille, sinon demandée.
- **Absences** : une cellule vide d’une couleur cochée comme « absent » (type
  choisi, Congés payés par défaut), ou un code associé à un type d’absence. Tout
  autre texte (M, F…) est une affectation : présent. Les couleurs surtout posées
  le week-end ne sont pas proposées d’office. Les couleurs conditionnelles sont
  ignorées et signalées : seules comptent les couleurs posées à la main.
- **Couleur des membres**. L’aperçu indique les changements pour chaque profil.
  Tempo reprend une couleur unique parmi les cellules vides d’absence cochées,
  sur les demi-journées travaillées de la période, même déjà importées. Les
  formules, contradictions, codes, fonds blancs et gris de grille (D9D9D9,
  F0F0F0) sont écartés. Plusieurs couleurs possibles déclenchent un avertissement
  et laissent la couleur du profil inchangée. Un nouveau compte garde alors sa
  couleur par défaut. Un autre superadministrateur conserve toujours sa couleur.
  Cochez **Conserver les couleurs des comptes existants** pour limiter la reprise
  aux nouveaux comptes. Pour réparer un ancien import, relancez le même fichier
  sans cocher cette option. Vérifiez les noms, les couleurs et le nombre
  d’absences avant de confirmer. Si seules les couleurs changent, l’opération
  est auditée sans créer d’absence ou de mouvement de solde.
- **Personnes** : rapprochées des comptes actifs de l’organisation par adresse,
  nom complet, prénom seul s’il est unique, ou nom affiché. Un nom ambigu est
  écarté avec une remarque, jamais deviné. Les personnes inconnues reçoivent, au
  choix, un compte Employé dont l’identifiant est tiré du nom écrit dans le
  planning (« Camille » → « camille@tempo.local », « Zoé Essai » →
  « zoe.essai@tempo.local », suffixe .2, .3… s’il est déjà pris dans tout Tempo)
  avec un mot de passe provisoire affiché une seule fois, et l’équipe choisie.
- **Regroupement** : les demi-journées absentes travaillées deviennent des
  absences continues qui enjambent les jours non travaillés laissés vides
  (week-end, férié, temps partiel) ; une affectation écrite un jour non travaillé,
  une demi-journée présente, inconnue, incertaine (formule, lignes contradictoires)
  ou déjà occupée dans Tempo coupe l’absence. La durée suit le rythme et les fériés
  de chaque personne (ceux de l’année doivent être générés).
- **Enregistrement** : absences validées, sans décompte de solde (le planning ne
  dit ni le motif ni le solde : ajuster les soldes ensuite si besoin), sans
  notification, avec un événement « repris du planning » sur chaque demande, un
  lot d’import et un événement d’audit qui ne compte que des nombres. Tout se fait
  dans une transaction sérialisable, refusée si Tempo ou le classeur ont changé
  depuis l’aperçu (empreinte).
- **Relancer** ne crée pas de doublon : une demi-journée déjà occupée dans Tempo
  n’est jamais recréée, et une absence de Tempo absente du planning n’est jamais
  modifiée (elle est seulement comptée dans l’aperçu).
- Bornes : 5 Mo, 12 feuilles, 367 jours, 500 personnes, 10 000 absences.

La page **Vérifier un ancien planning Excel** sert à un contrôle ponctuel avant
d’archiver l’ancienne feuille. Elle nécessite `export.all` et un droit de
consultation du calendrier d’équipe. Elle utilise le même périmètre que le calendrier
exporté, toujours dans l’organisation du compte connecté. Une personne hors
périmètre n’est pas révélée ni reconnue.

L’outil n’apparaît plus dans la navigation principale. L’ancienne adresse
`/rapprochement-excel` redirige vers `/admin/rapprochement-excel`, avec les mêmes
contrôles d’accès que les actions serveur. La comparaison n’importe aucune
absence, aucun solde et ne crée aucune synchronisation avec Excel.

1. Choisir un fichier `.xlsx` (5 Mo maximum), puis sa feuille visible.
2. Vérifier l’aperçu et choisir le format, les colonnes et la période.
3. Pour un planning, confirmer les codes et couleurs qui signifient une absence.
4. Lancer la comparaison et examiner les écarts et les éléments exclus.

Les formats proposés sont une liste d’absences (début/fin et demi-journées
facultatives), un planning avec une date complète par colonne, et le calendrier
mensuel SAUGE exporté par Tempo. Celui-ci distingue deux colonnes par jour.
Les noms complets ou adresses e-mail sont préférables aux prénoms ; un prénom
ambigu ne produit aucune correspondance. Les dates sont des dates Excel, ISO
`AAAA-MM-JJ` ou françaises `JJ/MM/AAAA`, avec l’année explicite.

La liste doit être complète pour les personnes présentes dans le fichier et
la période choisie. Une personne sans ligne ne peut pas être comparée. Pour les
plannings, seules les dates reconnues sont couvertes. Les doublons contradictoires,
codes inconnus et formules excluent les créneaux concernés : ils ne sont pas
transformés en présence. Une liste avec une période invalide exclut toute la
personne pour éviter un faux écart. Les week-ends sont exclus par défaut et peuvent
être inclus. Il s’agit de présence au calendrier, pas de jours facturés, de soldes
ou de règles de travail individuelles.

Tempo compare les statuts `APPROVED`, `CANCELLATION_PENDING` et `SHORTEN_PENDING`.
La dernière période pré-validée reste utilisée tant qu’une annulation ou un
raccourcissement attend sa décision. Les demandes simplement soumises ne valent
pas une absence pré-validée. La feuille Excel n’est pas considérée automatiquement
comme plus fiable que Tempo : les écarts nécessitent une vérification humaine.

Le fichier reste en mémoire pendant le traitement serveur et n’est pas enregistré.
Un événement d’audit conserve seulement la période, le format et des nombres.
Aucune personne, demande, notification ou écriture de solde n’est créée ou modifiée
par le rapprochement. La lecture des utilisateurs et demandes est cohérente dans
une transaction PostgreSQL `REPEATABLE READ`. Le résultat représente cet instant.
Changer un réglage retire le résultat précédent. Le CSV téléchargeable contient
uniquement les écarts affichés et protège les cellules contre les formules.

Les formats `.xls`, macros, liens externes, classeurs chiffrés, palettes de couleurs
personnalisées et mises en forme conditionnelles sont refusés avec une explication ;
les couleurs du thème du classeur (teintes comprises) et la palette standard d’Excel
sont lues. Les limites
d’archive, de décompression réelle, de feuilles, lignes, colonnes et cellules sont
contrôlées avant comparaison ; un dépassement ne produit jamais un résultat partiel.
Une période est limitée à 367 jours, le périmètre à 500 personnes et 10 000 absences.
Les anciens exports SAUGE produits hors UTC peuvent contenir des en-têtes de mois
décalés sur la veille : réexporter depuis la version corrigée. Aucune correction de
date ambiguë n’est devinée à la lecture.

Ce parcours a été validé avec des classeurs synthétiques. La compatibilité exacte
avec la feuille réelle de l’équipe nécessite de vérifier son aperçu et sa légende.
