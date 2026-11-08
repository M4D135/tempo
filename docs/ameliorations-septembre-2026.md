# Planning et fiabilité — septembre 2026

Le pilotage applique désormais les rattachements à leur date effective et compte
chaque absence provisoire une seule fois. Une liste des demi-journées sous tension
sur 14 jours distingue déficit confirmé et risque si les demandes sont
pré-validées. Les liens vers le calendrier respectent les droits du compte.

Dans « Poser un congé », la disponibilité des relais tient compte des horaires,
fériés et absences par demi-journée, sans afficher le motif des collègues. Un
calendrier manquant ou ambigu est signalé. La recherche propose jusqu'à trois
périodes proches, dans les deux semaines autour du choix initial, avec le même
décompte et sans alerte de simulation. L'utilisateur peut enregistrer un
brouillon dès l'étape des dates et le reprendre depuis ses demandes.

Les décisions et rappels créent leur email dans la transaction métier ; un
worker les expédie ensuite avec reprises limitées. Administration → Livraison
des notifications montre les états techniques de l'organisation. L'absence de
SMTP est affichée honnêtement : aucun ancien rappel ne sera expédié en rafale
lors d'une activation ultérieure. Voir [email-delivery.md](email-delivery.md).

Les corrections de fiabilité couvrent aussi les signatures SSO ES256, la rotation
des clés JWKS, le coût bcrypt d'un compte inexistant, l'acquisition mensuelle
concurrente et le mode de simulation de rétention sans écriture.

Le déploiement exige des parcours navigateur sur l'artefact standalone. Le test
de reprise vérifie aussi l'extraction isolée des trois archives de pièces
jointes. Les sauvegardes chiffrées hors site sont préparées, avec activation
distincte après configuration et essai : [backup-offsite.md](backup-offsite.md).

L'import CSV des comptes existait déjà et reste disponible avec les permissions
de gestion des utilisateurs **et** des rôles. Il est distinct d'un éventuel
import métier des historiques de congés. Cette livraison n'ajoute pas de MFA ni
de nouveau workflow d'acceptation du relais.
