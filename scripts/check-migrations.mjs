#!/usr/bin/env node
// Garde de porte (constat X2) : une migration NOUVELLE (absente de la liste
// des migrations déjà appliquées en PROD) ne peut ni supprimer, ni renommer,
// ni rendre une colonne obligatoire, ni ajouter une colonne NOT NULL sans
// DEFAULT, sauf marqueur explicite « -- tempo:migration-destructive <raison> ».
// L'ancien code doit pouvoir servir le nouveau schéma pendant la bascule et
// après un retour arrière.
//
// Usage : node scripts/check-migrations.mjs --applied <fichier> [--dir prisma/migrations]
// Le fichier liste un nom de migration appliquée par ligne.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MARKER = /^--\s*tempo:migration-destructive\s+\S/m;

/** Clauses ALTER séparées par les virgules hors parenthèses. Seuls les mots
 * de premier niveau sont utiles : IS NOT NULL dans un CHECK ne rend pas une
 * nouvelle colonne obligatoire ; un DEFAULT d’une autre colonne ne la protège
 * pas non plus. Les chaînes et identifiants cités ne sont pas des mots SQL. */
function topLevelClauses(statement) {
  const clauses = [''];
  let depth = 0, quote = '';
  for (let index = 0; index < statement.length; index++) {
    const character = statement[index];
    if (quote) {
      if (character === quote && statement[index + 1] === quote) index++;
      else if (character === quote) quote = '';
      else if (character === '\\' && quote === "'") index++;
      continue;
    }
    if (character === "'" || character === '"') { quote = character; clauses[clauses.length - 1] += ' '; continue; }
    if (character === '(') { depth++; clauses[clauses.length - 1] += ' '; continue; }
    if (character === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth) continue;
    if (character === ',') clauses.push('');
    else clauses[clauses.length - 1] += character;
  }
  return clauses;
}

export function destructiveStatements(sql) {
  const withoutComments = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  return withoutComments.split(';').map((statement) => statement.replace(/\s+/g, ' ').trim()).filter(Boolean).filter((statement) => {
    const drop = /\bDROP\b/i.test(statement.replace(/\bDROP\s+(DEFAULT|NOT\s+NULL)\b/gi, ''));
    const rename = /\bRENAME\b/i.test(statement);
    const setNotNull = /\bSET\s+NOT\s+NULL\b/i.test(statement);
    const addNotNull = /\bALTER\s+TABLE\b/i.test(statement) && topLevelClauses(statement).some((clause) =>
      /\bADD\s+(?:COLUMN\s+)?(?!CONSTRAINT\b|CHECK\b|FOREIGN\b|PRIMARY\b|UNIQUE\b)/i.test(clause)
      && /\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause));
    return drop || rename || setNotNull || addNotNull;
  });
}

export function checkMigrations(directory, applied) {
  const problems = [];
  for (const name of readdirSync(directory).sort()) {
    const file = join(directory, name, 'migration.sql');
    if (applied.has(name) || !existsSync(file)) continue;
    const sql = readFileSync(file, 'utf8');
    if (MARKER.test(sql)) continue;
    for (const statement of destructiveStatements(sql)) problems.push({ name, statement });
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argument = (flag) => { const index = process.argv.indexOf(flag); return index > 0 ? process.argv[index + 1] : undefined; };
  const appliedFile = argument('--applied');
  if (!appliedFile) { console.error('usage : check-migrations.mjs --applied <fichier> [--dir prisma/migrations]'); process.exit(2); }
  const applied = new Set(readFileSync(appliedFile, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean));
  const problems = checkMigrations(argument('--dir') ?? 'prisma/migrations', applied);
  if (problems.length) {
    console.error('Migration non additive refusée (ajoutez « -- tempo:migration-destructive <raison> » seulement après décision explicite) :');
    for (const problem of problems) console.error(`  ${problem.name} : ${problem.statement.slice(0, 200)}`);
    process.exit(1);
  }
  console.log('Migrations nouvelles : additives.');
}
