# Intégrité des comptes et du grand livre

La migration `20261004190000_core_integrity` ajoute une FK entre les demandes et
leur organisation, des contraintes sur les dates civiles et les quantités au
demi-jour, ainsi que des gardes de tenant et d’immutabilité. `NaN`, zéro au grand
livre et les signes contraires au type d’écriture sont refusés.

L’organisation d’une personne, d’un type, d’une demande ou d’un ajustement ne se
réaffecte pas par UPDATE. Le type d’une politique et l’identité d’un compte
(personne, type, bornes de période) sont fixes. Cette règle protège également
les insertions concurrentes de références. Une migration d’organisation ou de
comptes exige une procédure dédiée ; aucun écran courant ne la réalise.

Les écritures d’un compte clos restent possibles quand le service métier prévoit
une contrepassation. La garde SQL ne remplace pas cette règle du moteur. Les
seules modifications ordinaires d’une écriture sont les `SET NULL` effectués par
les FK lors de la suppression de la demande ou de l’ajustement référencé. Chaque
lien est indépendant ; quantité, auteur, date, motif et clé restent conservés.
Les identifiants historiques d’auteurs sans FK peuvent survivre à leur compte.

## Avant application

Avec l’environnement de la base cible fourni sans afficher ses secrets :

```sh
pnpm exec tsx scripts/preflight-t4-integrity.ts
```

Le script ouvre une transaction `READ ONLY`, à instantané cohérent, avec délais
de verrou et de requête bornés. Il affiche uniquement des nombres de violations
et sort en erreur si l’un est non nul. La migration revalide elle-même les
contraintes et les relations existantes, dans une transaction avec délai de
verrou de deux secondes. Elle ne répare aucune ligne. En cas d’échec, conserver
le diagnostic et identifier la cause avant toute nouvelle tentative.

## Bases jetables et copie DEV

- Le seed utilise `purgeDevelopmentDatabase`, qui borne l’exception TRUNCATE à
  sa transaction et à une base de développement ou de staging. `tempo_prod`
  reste refusée, même si la variable de session de maintenance est positionnée.
- Les tests nettoient leurs écritures avec `withTestLedgerCleanup`. Le helper
  exige `TEMPO_ENV=dev`, une URL loopback vers `*_test` et une connexion dont le
  nom réel correspond. Cette exception autorise DELETE, jamais la modification
  des faits. Elle ne doit pas entourer un scénario de test.
- L’anonymisation d’une copie `*_test` autorise uniquement le remplacement du
  motif par `Texte anonymisé`, sans changer les autres colonnes. Le mode est
  refermé avant la fin du service et disparaît aussi au rollback. La copie est
  anonymisée avant sa mise en service.

Les gardes sont des protections contre les erreurs applicatives. Le propriétaire
PostgreSQL conserve ses droits DDL ; elles ne constituent pas une isolation
contre un administrateur qui modifie volontairement le schéma.

## Index redondants

La migration `20261004191000_redundant_indexes` retire huit index simples dont
un index composite ou unique existant couvre le même préfixe. Les contraintes
uniques et les données restent conservées. Pour les recréer si les plans de
requête le justifient (hors transaction, sous surveillance des ressources) :

```sql
CREATE INDEX CONCURRENTLY "AclRole_organizationId_idx" ON public."AclRole" ("organizationId");
CREATE INDEX CONCURRENTLY "CloseoutRun_organizationId_idx" ON public."CloseoutRun" ("organizationId");
CREATE INDEX CONCURRENTLY "LeaveBalanceAccount_userId_idx" ON public."LeaveBalanceAccount" ("userId");
CREATE INDEX CONCURRENTLY "LeavePolicy_leaveTypeId_idx" ON public."LeavePolicy" ("leaveTypeId");
CREATE INDEX CONCURRENTLY "Site_organizationId_idx" ON public."Site" ("organizationId");
CREATE INDEX CONCURRENTLY "User_organizationId_idx" ON public."User" ("organizationId");
CREATE INDEX CONCURRENTLY "UserAclRole_userId_idx" ON public."UserAclRole" ("userId");
CREATE INDEX CONCURRENTLY "UserPermissionOverride_userId_idx" ON public."UserPermissionOverride" ("userId");
```
