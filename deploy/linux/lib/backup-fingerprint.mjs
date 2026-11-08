#!/usr/bin/env node
// Consume the framed psql COPY stream without printing or retaining row data.
// Raw COPY bytes (including each LF) are the SHA256 input, exactly as before.
import fs from 'node:fs';
import crypto from 'node:crypto';

const prefix = process.argv[2];
const marker = '@tempo-backup-v1:';
const fingerprints = [];
const migrations = [];
const seen = new Set();
let table = null;
let previous = '';
let phase = 'tables';
let complete = false;
let lineStart = true;
let rowLine = false;
let control = [];
let controlBytes = 0;
function refuse() { throw new Error('Flux de contrôle de sauvegarde incomplet ou invalide.'); }
function controlLine(bytes) {
  const text = bytes.toString('utf8');
  if (complete || text.length === 0) refuse();
  if (text.startsWith(marker + 'table:')) {
    const name = text.slice((marker + 'table:').length);
    if (phase !== 'tables' || table || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || seen.has(name) || (previous && name <= previous)) refuse();
    table = { name, hash: crypto.createHash('sha256'), count: 0 };
    seen.add(name); previous = name;
  } else if (text.startsWith(marker + 'end:')) {
    if (!table || text !== marker + 'end:' + table.name) refuse();
    fingerprints.push(`${table.name}\t${table.count}\t${table.hash.digest('hex')}\n`);
    table = null;
  } else if (text === marker + 'migrations') {
    if (phase !== 'tables' || table || seen.size === 0) refuse();
    phase = 'migrations';
  } else if (text === marker + 'complete') {
    if (phase !== 'migrations' || table || migrations.length === 0) refuse();
    complete = true;
  } else {
    if (phase !== 'migrations' || !/^[A-Za-z0-9_-]+\|[a-f0-9]{64}\|[tf]\|[tf]\|[0-9]+$/.test(text)) refuse();
    migrations.push(text + '\n');
  }
}
async function main() {
  if (!prefix) refuse();
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      const piece = chunk.subarray(start, end);
      if (lineStart) {
        if (complete) refuse();
        rowLine = table !== null && piece[0] === 123; // row_to_json always starts with '{'.
        lineStart = false;
      }
      if (rowLine) {
        // Keep hashing even if a row spans arbitrarily many input chunks.
        table.hash.update(piece);
      } else {
        const data = newline < 0 ? piece : piece.subarray(0, -1);
        controlBytes += data.length;
        if (controlBytes > 4096) refuse();
        control.push(data);
      }
      if (newline >= 0) {
        if (rowLine) {
          table.count += 1;
          if (!Number.isSafeInteger(table.count)) refuse();
        } else {
          controlLine(Buffer.concat(control));
          control = []; controlBytes = 0;
        }
        lineStart = true; rowLine = false;
      }
      start = end;
    }
  }
  if (!lineStart || !complete || table) refuse();
  // No proof files are emitted for truncated or otherwise malformed streams.
  const files = [`${prefix}.fingerprints.tsv`, `${prefix}.migrations.tsv`];
  if (files.some((file) => fs.existsSync(file))) refuse();
  fs.writeFileSync(files[0], fingerprints.join(''), { mode: 0o600, flag: 'wx' });
  try { fs.writeFileSync(files[1], migrations.join(''), { mode: 0o600, flag: 'wx' }); }
  catch (error) { fs.unlinkSync(files[0]); throw error; }
}
main().catch(() => { console.error('Sauvegarde : flux de contrôle incomplet ou invalide ; aucune donnée privée affichée.'); process.exitCode = 1; });
