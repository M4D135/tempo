// Génération CSV sûre : neutralisation d'injection de formules, séparateur
// point-virgule (convention française), BOM UTF-8 pour Excel.

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Neutralise les débuts de formule (= + - @ tabulation) — OWASP CSV injection
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[";\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const lines = [headers.map(csvCell).join(';'), ...rows.map((r) => r.map(csvCell).join(';'))];
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export function csvResponse(filename: string, content: string): Response {
  return new Response(content, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

/** Cellules du contrat interop-v1. L'apostrophe protectrice est elle-même
 * échappée : décoder une fois après lecture CSV restitue toujours le texte exact. */
export function encodeInteropCsvValue(value: string | number | null | undefined): string {
  const text = value == null ? '' : String(value);
  return /^['=+\-@\t\r\n]/.test(text) || /^\s+[=+\-@]/u.test(text) ? `'${text}` : text;
}

export function decodeInteropCsvValue(value: string): string {
  return value.startsWith("'") ? value.slice(1) : value;
}

export function buildInteropCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  return buildCsv(headers, rows.map((row) => row.map(encodeInteropCsvValue)));
}
