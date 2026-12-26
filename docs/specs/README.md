# Specs Tempo — Chantiers métier

Dossier de spécifications techniques issu de l'audit métier du 2026-07-27
(relevé §16). Chaque spec est un document autonome, référençant le schéma Prisma
réel et l'état du code au moment de la rédaction.

## Convention

- Une spec par fichier : `NN-slug.md` (numéro à 2 chiffres, slug kebab).
- Format standard à 16 sections (voir `_contexte.md`).
- Statut par spec : **Brouillon** → **En revue** → **Verrouillé**.
- Aucune spec n'est implémentée tant qu'elle n'est pas **Verrouillée** par David.

## Index

| #  | Spec                       | Priorité | État du code                                     | Statut    |
|----|----------------------------|----------|--------------------------------------------------|-----------|
| 01 | [Clôture annuelle](01-cloture-annuelle.md)                 | P0 | `closeout.ts` + `close-year.ts` existent, à câbler          | Brouillon |
| 02 | [Offboarding](02-offboarding.md)                           | P0 | Aucun traitement, seulement `status=DISABLED`               | Brouillon |
| 03 | [Annulation (garde + partielle)](03-annulation-garde-temporelle.md) | P0 | `state.ts` existe, garde + partielle manquantes | Brouillon |
| 04 | [Couverture (re-check approbation)](04-couverture-recheck-approbation.md) | P1 | `coverage.ts` à la soumission seulement | Brouillon |
| 05 | [Rappels automatiques](05-rappels-automatiques.md)         | P1 | `notify()` prêt, aucun job de relance                       | Brouillon |
| 06 | [Délégations UI](06-delegations-ui.md)                     | P1 | `Delegation` utilisé en workflow, pas d'UI manager          | Brouillon |
| 07 | [Acquisition au fil de l'eau (ACCRUAL)](07-acquisition-eau-accrual.md) | P2 | Enum `ACCRUAL` + réf. `balance.ts`, pas de job | Brouillon |
| 08 | [ACL décisions](08-acl-decisions.md)                       | P2 | Moteur OK, `User.role` encore lu pour décider              | Brouillon |
| 09 | [Périodes CP configurables](09-periodes-cp-configurables.md) | P2 | `periodStart/End` fixe sur le compte                       | Brouillon |
| 10 | [Projection jours perdus](10-projection-jours-perdus.md)   | P3 | Rien                                                        | Brouillon |

## Dépendances entre specs

```
01 Clôture annuelle ─┬─► 07 ACCRUAL (période de référence commune)
                     └─► 09 Périodes CP (borne de clôture configurable)
                       ► 10 Projection (solde projeté en fin de période)

02 Offboarding ─► 07 ACCRUAL (ne plus créditer un désactivé)

05 Rappels ─► 10 Projection (rappel mensuel « jours à perdre »)
```

- **01, 02, 03** forment le socle P0 (sécurité comptable & RH).
- **04, 05, 06** améliorent le quotidien opérationnel (P1).
- **07, 08, 09** structurent le modèle pour le long terme (P2).
- **10** est une valeur d'usage qui s'appuie sur tout le reste (P3).

## Volumétrie produite

10 specs, ~1 940 lignes, ~15 700 mots au total. Toutes au format standard à
16 sections (vérifié). Rédigées par délégation au Spark (`spark-local`,
modèle `gpt-oss-120b`) à partir d'extraits vérifiés de l'état réel du code.

## Cohérence vérifiée

- **Énumérations** : toutes les énums citées dans les specs existent dans
  `prisma/schema.prisma` (zéro énumération inventée).
- **Modèles** : un seul modèle nouveau référencé — `AccrualRun` (spec 07),
  proposé explicitement en section 5 comme nouvelle entité d'idempotence, en
  miroir de `CloseoutRun` (spec 01). À valider au verrouillage.
- **Nouveaux modèles proposés** (tous en section 5, à examiner à la revue) :
  `CloseoutRun` (01), `AccrualRun` (07). Aucune autre table nouvelle n'est
  introduite — les autres specs se contentent de champs additionnels
  (`User.offboardingProcessedAt`, `LeaveBalanceAccount.frozen`,
  `LeavePolicy.monthlyAccrual`, `LeaveType.annualCap`, etc.) ou de clés JSON
  dans `Organization.settings`.

## Fichiers internes (ne pas publier seuls)

- `_contexte.md` — vocabulaire, conventions, schéma, format standard (injecté
  dans chaque prompt de génération).
- `_prompt_systeme.md` — rôle et règles du rédacteur.
- La commande optionnelle `tempo specs 01 cloture-annuelle fichier.md` charge ces deux textes et les extraits vérifiés du chantier. Elle délègue une rédaction à la fois au client local `~/bin/kbza`. L’exploitant doit avoir autorisé cet envoi au Spark. La commande conserve le résultat et le suivi sous `~/.local/state/tempo/specs`. L’option `--replace` autorise le remplacement d’un document existant.
- `tempo specs sequence dossier` reprend la série 02 à 10 et conserve les spécifications déjà rédigées. Le dossier contient les extraits de code au format `etat-02-offboarding.md` et suivants, selon la liste de `rust/specs.rs`.

## Processus de rédaction

Les brouillons ont été générés en déléguant la rédaction au Spark
(`spark-local`, modèle `gpt-oss-120b`) à partir d'un extrait vérifié de l'état
réel du code pour chaque chantier. Chaque spec reste à valider par David avant
verrouillage : les sections « 16. Décisions ouvertes » listent les points à
trancher.

## Vérification rapide

```bash
# Lister les specs et leur taille
ls -la docs/specs/[0-9]*.md

# Compter les mots par spec
wc -w docs/specs/[0-9]*.md

# Vérifier qu'aucune spec ne référence une table inexistante
# (les tables valides sont listées dans _contexte.md)
grep -rn "model \w" prisma/schema.prisma
```
