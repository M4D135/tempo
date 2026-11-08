# Audit d’isolation par organisation

## Invariant appliqué

`User.organizationId` est la frontière de sécurité de Tempo. L’organisation
provient toujours de l’utilisateur authentifié (ou du propriétaire vérifié
d’un token calendrier) et jamais d’un identifiant fourni par le navigateur.

- Toute liste ajoute `organizationId` directement, ou via une relation
  propriétaire (`account.user.organizationId`,
  `holiday.holidayCalendar.organizationId`, etc.).
- Toute mutation par identifiant commence par une lecture bornée au tenant.
- Toute clé étrangère reçue (utilisateur, équipe, type, rôle, calendrier,
  compétence) est vérifiée dans le même tenant avant écriture.
- `isSuperAdmin` contourne les permissions ACL, pas la frontière
  d’organisation.
- Une assignation `UserAclRole` vers un rôle d’un autre tenant est ignorée par
  le moteur ACL, même si elle a été injectée directement en base.
- La migration ACL assigne le rôle Administration sans jamais promouvoir le
  compte en `isSuperAdmin`; les flags fondateurs existants sont préservés tels
  quels.

## Surfaces durcies

| Surface | Protection |
| --- | --- |
| Demandes et validations | Recherche par ID bornée, lecture privée via ACL, décisions et transitions bornées |
| Administration | Permissions ACL par domaine et validation des références entrantes |
| Rôles ACL | Rôle et utilisateur obligatoirement dans la même organisation |
| Soldes | Comptes, types, utilisateurs, exports et ajustements bornés |
| Chargement de données métier | Surface applicative retirée : aucune page, action, route API ni modèle téléchargeable |
| Exports | Audit, demandes et soldes filtrés par organisation; autorisation ACL |
| Messagerie | Conversation, lecture, suppression et destinataire bornés |
| Calendriers | Exports et abonnements liés au tenant du compte/token |
| Avatars | Une session ne peut charger que les avatars de son organisation |
| Offboarding | Cible, acteur, validations, délégations, soldes et réaffectations bornés |

Les tests unitaires `acl-fresh-permissions.test.ts` et
`tenant-isolation.test.ts` couvrent respectivement l’injection d’un rôle
étranger et l’IDOR d’une demande. `migrate-acl-safety.test.ts` empêche la
réintroduction d’une promotion automatique des administrateurs client.

## Limites impossibles à supprimer sans refonte Account/Membership

1. Un `User` ne peut appartenir qu’à une organisation. Il est impossible de
   représenter une même identité dans plusieurs tenants avec des rôles
   différents sans séparer `Account` et `Membership`.
2. `User.email` est globalement unique. Deux organisations ne peuvent donc pas
   inviter la même adresse, et la connexion ne peut pas proposer un choix de
   tenant.
3. Plusieurs relations ne garantissent pas en base que leurs deux extrémités
   partagent le même `organizationId` (`UserAclRole`, `TeamMembership`,
   hiérarchie manager, site/calendrier, compétences). Les gardes applicatifs
   bloquent les flux Tempo, mais une écriture SQL directe peut encore créer une
   donnée incohérente.
4. La demande de compte publique accepte désormais un code d’espace explicite
   (`slug` ou `?espace=`). Elle refuse les espaces inexistants et ne rattache
   jamais une demande au premier tenant trouvé.

La refonte cible est `Account` (identité/authentification globale) +
`Membership` (organisation, statut, préférences et rôles), avec clés composées
ou contraintes SQL assurant la cohérence des relations tenant.
