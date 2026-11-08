#!/usr/bin/env bash
# Génère une spec Tempo via le Spark (spark-local, gateway TLS 192.168.1.114:4170)
# et écrit le résultat DIRECTEMENT vers le fichier cible. Aucune sortie de
# contenu dans le contexte de l'orchestrateur : seul un résumé court est renvoyé.
#
# Usage :
#   _generer_avec_spark.sh <numéro> <slug> <fichier_etat_code.md>
#
# Exemple :
#   _generer_avec_spark.sh 01 cloture-annuelle /tmp/etat-01.md
#
# Dépendances : curl, jq. Fichiers requis :
#   - CA      : ~/.config/kbza/spark-gateway-ca.crt
#   - Jeton   : ~/.config/kbza/spark-gateway-mac-token
#   - Contexte: docs/specs/_contexte.md
#   - Prompt  : docs/specs/_prompt_systeme.md
#   - État    : fichier passé en argument (extrait code réel du chantier)
#
# Le prompt utilisateur est construit : contexte commun + état code + directive
# de produire UNIQUEMENT le markdown de la spec au format standard.

set -euo pipefail

NUM="${1:?numéro manquant}"
SLUG="${2:?slug manquant}"
ETAT_FILE="${3:?fichier état code manquant}"

# Forcer l'interprétation en base 10 (sinon 08/09 sont vus comme octal invalide
# par printf sous bash/zsh).
NUM=$(( 10#$NUM ))
NUM2="$(printf '%02d' "$NUM")"

REPO="/Users/david/Documents/Projets/tempo"
SPECS_DIR="$REPO/docs/specs"
CTX="$SPECS_DIR/_contexte.md"
SYS="$SPECS_DIR/_prompt_systeme.md"
OUT="$SPECS_DIR/${NUM2}-$SLUG.md"

CA="$HOME/.config/kbza/spark-gateway-ca.crt"
TOKEN_FILE="$HOME/.config/kbza/spark-gateway-mac-token"
BASE="https://192.168.1.114:4170/v1"
MODEL="spark-local"

for f in "$CTX" "$SYS" "$ETAT_FILE" "$CA" "$TOKEN_FILE"; do
  [ -r "$f" ] || { echo "ERR fichier manquant: $f" >&2; exit 2; }
done
TOKEN="$(cat "$TOKEN_FILE")"

read -r -d '' USER_PROMPT <<EOF || true
Tu rédiges la spécification « ${NUM2} — $SLUG » pour l'application Tempo.

CONTEXTE COMMUN (vocabulaire, conventions, schéma, format standard) :
---
$(cat "$CTX")
---

ÉTAT RÉEL DU CODE POUR CE CHANTIER (extraits vérifiés) :
---
$(cat "$ETAT_FILE")
---

DIRECTIVES :
- Produis UNIQUEMENT le markdown de la spec, en français, au format standard
  décrit dans le contexte commun (sections 1 à 16).
- Référence UNIQUEMENT les vrais modèles/énumérations/champs listés dans le
  contexte. N'invente aucune table ni aucun champ.
- Toute action métier doit prévoir l'idempotence et l'audit.
- Date civile ISO YYYY-MM-DD partout ; pas de timestamp pour une date civile.
- Précise pour chaque décision de conception la motivation et l'alternative
  écartée.
- En section 16 « Décisions ouvertes », liste les points qui doivent être
  tranchés par David (pas de choix arbitraire caché).
- N'ajoute AUCUN commentaire, AUCUNE explication hors markdown, AUCUNE
  balise de code entourant le tout. Commence directement par la ligne
  « # ${NUM2} — ».
EOF

# Construction du payload chat/completions via jq (échappe correctement).
PAYLOAD=$(jq -n \
  --arg model "$MODEL" \
  --arg sys "$(cat "$SYS")" \
  --arg user "$USER_PROMPT" \
  '{
     model: $model,
     temperature: 0.3,
     max_tokens: 6000,
     messages: [
       { role: "system", content: $sys },
       { role: "user",   content: $user }
     ]
   }')

RESP_FILE="$(mktemp)"
HTTP=$(curl -sS --max-time 600 --cacert "$CA" \
        -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: application/json" \
        -w '%{http_code}' -o "$RESP_FILE" \
        -X POST "$BASE/chat/completions" --data "$PAYLOAD") || HTTP="000"

if [ "$HTTP" != "200" ]; then
  echo "ERR HTTP $HTTP — voir $RESP_FILE" >&2
  head -c 600 "$RESP_FILE" >&2
  exit 3
fi

# Extraction + écriture directe vers fichier (le contenu ne remonte pas dans
# le contexte de l'orchestrateur ; seul le résumé le fait).
CONTENT=$(jq -r '.choices[0].message.content // empty' "$RESP_FILE")
[ -n "$CONTENT" ] || { echo "ERR contenu vide — voir $RESP_FILE" >&2; exit 4; }

printf '%s\n' "$CONTENT" > "$OUT"
MOTS=$(wc -w < "$OUT" | tr -d ' ')
LIGNES=$(wc -l < "$OUT" | tr -d ' ')
rm -f "$RESP_FILE"

echo "OK $OUT  (${LIGNES} lignes, ${MOTS} mots)"
