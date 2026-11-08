# Rattacher les comptes de la copie DEV existante

Cette procédure préserve les lignes et données métier servies : aucune restauration,
aucun remplacement, aucune réinitialisation. Elle n’ouvre aucun endpoint. Elle est
réservée à l’exploitant qui dispose déjà d’un accès authentifié aux environnements.
Aucun mot de passe de collaborateur n’est demandé ni transporté.

## Préconditions et preuve d’origine

1. Préparer les identités partagées sur l’hôte avec `migrate-identity-host.ts` et
   traiter ses conflits. Ne pas encore retirer la protection HTTP de DEV.
2. Provisionner le compte administrateur DEV dédié dans l’organisation voulue
   avant l’activation partagée. Il doit être actif, super-administrateur,
   `identitySource=dev-local` et porter `TEMPO_DEV_ADMIN_LOGIN`.
3. Utiliser une copie DEV issue de cette organisation de l’hôte, ayant conservé
   `Organization.id`, son slug, `User.id` et `User.createdAt`. L’anonymisation des
   adresses ne change pas ces valeurs. Un rapprochement par adresse ou nom est
   interdit. Si ces identifiants ou dates ont été recréés, la procédure refuse :
   il faut établir la provenance depuis les archives d’exploitation avant de
   concevoir une autre correspondance. Ne jamais modifier les IDs pour faire passer
   le contrôle.
4. Exporter une sélection explicite de comptes ordinaires. Les comptes DEV avec
   droits administratifs ou globaux, super-administrateurs et rôle historique
   ADMIN sont refusés, même si leur email a été anonymisé. Les droits d’équipe
   ordinaires, relations, demandes et soldes ne sont pas modifiés.

## Export depuis le processus de l’hôte

Dans le checkout de la release, avec l’environnement habituel de PROD déjà chargé
(`TEMPO_ENV=prod`, identité partagée et rôle hôte), créer un fichier privé
`selection.json` contenant uniquement la liste JSON des `User.id` sélectionnés.
L’acteur est un super-administrateur actif de l’organisation, relu en base.

```
pnpm exec tsx scripts/migrate-identity-dev.ts export --actor HOST_ACTOR_ID --organization ORGANIZATION_ID --users /chemin/prive/selection.json --output /chemin/prive/liaisons.json
```

L’export lit une transaction PostgreSQL en lecture seule, n’exporte ni adresses,
ni noms, ni empreintes de mots de passe. Il imprime un reçu `hostSha256` ; conserver
ce reçu issu de la connexion hôte authentifiée. Transférer le fichier par le canal
opérateur existant. **Ne jamais recalculer l’empreinte attendue à partir du fichier
reçu sur DEV : cela ne prouverait pas sa provenance.** La confiance réside dans
le reçu obtenu directement de l’hôte et dans l’accès d’exploitation authentifié,
pas dans un SHA choisi par un utilisateur web. Aucune API n’accepte ce manifeste.

## Aperçu puis application sur DEV

Dans le checkout DEV, charger son environnement habituel (`TEMPO_ENV=dev`, identité
partagée en rôle client, jeton de lecture seulement). Le compte admin DEV dédié
reste utilisable sans session navigateur. L’export expire après 24 heures.

```
pnpm exec tsx scripts/migrate-identity-dev.ts preview --actor DEV_ADMIN_ID --organization ORGANIZATION_ID --input /chemin/prive/liaisons.json --host-sha256 SHA_DU_RECU_HOTE
```

Relire tous les identifiants `ready`, `alreadyLinked` et `conflicts`. Tout conflit
fait échouer la commande. Le `previewSha256` lie le manifeste, l’acteur et l’état
actuel des comptes et de leurs permissions. Une modification entre aperçu et
application oblige à relire un nouvel aperçu.

```
pnpm exec tsx scripts/migrate-identity-dev.ts apply --actor DEV_ADMIN_ID --organization ORGANIZATION_ID --input /chemin/prive/liaisons.json --host-sha256 SHA_DU_RECU_HOTE --preview-sha256 SHA_DE_L_APERCU
```

L’application relit les comptes, leurs droits, le tenant et la version de chaque
identité. Elle applique tout le lot dans une transaction sérialisable, ou rien.
Seuls le lien d’identité, l’empreinte locale (retirée) et l’obligation de changement
de mot de passe sont modifiés. Les anciennes sessions de ces comptes sont révoquées
et chaque liaison est auditée avec l’empreinte du manifeste. La commande ne crée
aucune session ni aucun compte. Un nouvel aperçu permet un rejeu sans mutation des
liaisons déjà conformes.

Les collaborateurs peuvent ensuite se connecter avec leurs identifiants principaux,
sur leur **même `User.id` DEV**, même si l’adresse locale est anonymisée. Tester ce
premier accès puis les contrôles de transition avant toute suppression Basic Auth.
Ne configurer l’ouverture de comptes vierges (`TEMPO_DEV_SELF_PROVISION_ORG`) qu’après
traitement des comptes existants : ce mécanisme séparé ne remplace pas leur migration.
Les comptes privilégiés restent fermés à cette association ; l’administration DEV
passe par le compte local dédié, sans importer les droits de PROD.

## Retirer les anciennes connexions avant la garde de bascule

Une fois toutes les liaisons sélectionnées appliquées, préparer les moyens de
connexion de l’organisation, sans anonymiser ni remplacer les données métier :

```
pnpm exec tsx scripts/migrate-identity-dev.ts prepare --actor DEV_ADMIN_ID --organization ORGANIZATION_ID --input /chemin/prive/liaisons.json --host-sha256 SHA_DU_RECU_HOTE --output /chemin/prive/identite-preparee.stamp
```

Cette étape retire les empreintes locales et révoque les sessions des comptes
ordinaires de cette organisation. Les comptes non rattachés restent fermés ;
ils ne récupèrent aucun accès avec l’ancien secret DEV. Le compte admin local
dédié reste conservé. La commande refuse un magasin `IdentitySubject` non vide,
qu’il faut examiner avant de poursuivre, et refuse les bases autres que
`tempo_dev` ou des bases Tempo `_test` en boucle locale.

Le reçu `identity-preserving-data-v1` est créé avec permissions privées, sans
écraser un fichier existant, uniquement après le commit. Il identifie la base,
l’hôte, le port, l’organisation et le SHA de la correspondance validée. **Il
n’affirme pas que les données ont été anonymisées.** L’outil reste borné à l’organisation du seul admin DEV configuré. Si une autre
organisation contient encore des credentials ordinaires, la garde bloque : cette
procédure ne les modifie pas implicitement et ne permet pas un passage intertenant.
La garde vérifie l’ensemble de la base et refuse tout hash ordinaire, sujet local
ou admin dédié non conforme restant.
Un reçu ne remplace jamais ces contrôles SQL réels. Si l’écriture du reçu échoue
après le commit, relancer vers un nouveau fichier : la préparation est rejouable.
