# Cahier de relève et compétences datées

## Transmettre entre services

Le cahier de relève est accessible dans **Relève** (`/releve`). L’administrateur
active **Cahier de relève** dans les fonctionnalités de l’entreprise, puis choisit
les équipes concernées. Ce nouvel outil est désactivé par défaut et nécessite le
planning. Il reste indépendant des passations de dossiers lors d’un congé.

Choisir l’équipe et la journée de service, puis créer une relève pour la journée
entière ou pour un créneau réellement publié ce jour-là. Renseigner le titre et
les consignes, incidents ou actions à reprendre. **Enregistrer le brouillon** ne
diffuse rien. Relire la version enregistrée dans l’aperçu avant **Publier**. Une
saisie non enregistrée bloque la publication de la version précédente.

La rédaction et la publication reprennent les droits de gestion du planning de
l’équipe. La consultation reprend ses droits de lecture et ses périodes
d’appartenance ; une personne ne voyant que son propre service doit avoir un
service publié pour la journée concernée. Les notifications sont internes, sans
transmettre le contenu des consignes ou incidents par email.

Chaque publication conserve son texte et le service concerné. Une modification
prépare une nouvelle version, sans modifier la précédente. Lire la page ne valide
rien : chaque personne doit cocher puis confirmer la lecture du texte affiché.
Une nouvelle publication demande une nouvelle confirmation. Les responsables
peuvent consulter les lectures confirmées de chaque version. Désactiver le
module conserve le publié, l’historique et la confirmation des textes existants.

## Vérifier la validité des compétences

**Administration → Compétences → Validité et renouvellements** regroupe les
qualifications actuelles et historiques. La migration conserve toutes les
anciennes attributions sans limite de date ; elle ne choisit aucune échéance.
Une nouvelle attribution créée depuis l’administration commence aujourd’hui,
sans qualifier rétroactivement les anciens services.

Pour chaque personne et compétence, définir une ou plusieurs périodes. Les
dates de début et de fin sont inclusives. Une date vide n’impose pas de borne.
Ajouter un renouvellement conserve les périodes précédentes. Deux périodes
contiguës assurent la continuité ; une interruption entre elles invalide la
qualification pendant cette interruption. Retirer toutes les périodes signifie
qu’aucune date n’est valable. Les anciennes versions restent dans l’historique.

Retirer un détenteur dans le formulaire général clôture sa qualification à la
veille du jour courant, sans supprimer ses périodes passées. Réattribuer une
qualification clôturée ajoute une période à partir d’aujourd’hui. Utiliser
l’éditeur des dates pour une autre date d’effet ou une échéance précise.

Le filtre **À renouveler dans les 30 jours** montre les échéances proches ;
**Sans validité aujourd’hui** inclut les expirations, interruptions et périodes
futures. Ces indicateurs n’envoient aucun nouveau rappel email automatique.

Pour renouveler une qualification, ouvrez sa fiche. Décochez **Qualification
sans limite de date** si elle était illimitée. **Ajouter un renouvellement**
propose le lendemain de la dernière fin renseignée. Décalez le début si une
interruption a eu lieu et vérifiez **Historique des dates** après enregistrement.
Si la fiche change pendant la saisie, rechargez-la avant de reprendre.

Planning, remplacement et couverture utilisent la qualification à la date du
service, au lieu de supposer qu’une qualification est valable indéfiniment. Un
service traversant minuit exige une validité continue jusqu’à son dernier jour.
Les modifications de dates sont versionnées et auditées, avec contrôle de la
version pour éviter d’écraser une mise à jour faite par une autre personne.
