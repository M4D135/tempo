/** Lecteur CSV indépendant pour les assertions de contenu (BOM, CRLF, citations). */
export function readSemicolonCsv(content: string): string[][] {
  const text = content.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quoted) {
      if (character === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"' && field === '') {
      quoted = true;
    } else if (character === ';') {
      row.push(field); field = '';
    } else if (character === '\r' || character === '\n') {
      if (character === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += character;
  }
  if (quoted) throw new Error('CSV tronqué dans un champ cité');
  if (row.length || field.length) rows.push([...row, field]);
  return rows;
}
