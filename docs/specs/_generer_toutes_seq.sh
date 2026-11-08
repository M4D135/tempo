#!/usr/bin/env bash
# Génère séquentiellement les 9 specs restantes via le Spark, une à la fois.
# Écrit directement vers fichiers ; n'affiche qu'un résumé court par spec.
# Reprenable : saute une spec déjà présente et non vide.

set -euo pipefail

SPECS_DIR="/Users/david/Documents/Projets/tempo/docs/specs"
GEN="$SPECS_DIR/_generer_avec_spark.sh"

# Tableau « slug|fichier_etat » (sans numéro : l'indice de boucle le fournit).
SPECS=(
  "offboarding|/tmp/etat-02-offboarding.md"
  "annulation-garde-temporelle|/tmp/etat-03-annulation.md"
  "couverture-recheck-approbation|/tmp/etat-04-couverture.md"
  "rappels-automatiques|/tmp/etat-05-rappels.md"
  "delegations-ui|/tmp/etat-06-delegations.md"
  "acquisition-eau-accrual|/tmp/etat-07-accrual.md"
  "acl-decisions|/tmp/etat-08-acl.md"
  "periodes-cp-configurables|/tmp/etat-09-periodes-cp.md"
  "projection-jours-perdus|/tmp/etat-10-projection.md"
)

total=${#SPECS[@]}
i=0
for entry in "${SPECS[@]}"; do
  i=$((i+1))
  NUM=$((i+1))                 # 02..10
  SLUG="${entry%%|*}"
  ETAT="${entry##*|}"
  NUM2="$(printf '%02d' "$NUM")"
  OUT="$SPECS_DIR/${NUM2}-${SLUG}.md"

  if [ -s "$OUT" ]; then
    echo "SKIP $OUT déjà présent"
    continue
  fi

  echo ">>> [$i/$total] $NUM2 $SLUG — $(date +%H:%M:%S)"
  for attempt in 1 2 3; do
    if "$GEN" "$NUM" "$SLUG" "$ETAT" 2>&1; then
      break
    fi
    echo "    retry $attempt/3 dans ${attempt}0s…"
    sleep "${attempt}0"
  done
done

echo "=== TERMINÉ — specs : ==="
ls -la "$SPECS_DIR"/[0-9]*.md 2>/dev/null
