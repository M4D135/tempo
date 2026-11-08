import { describe, expect, it } from 'vitest';
import {
  findColumn,
  normalizeHeader,
  parseCsv,
  parseUserImportRows,
} from '@/server/services/user-import';

describe('parseCsv', () => {
  it('détecte le séparateur point-virgule et gère les guillemets', () => {
    const rows = parseCsv('a;b;c\n"1;2";x;y\n');
    expect(rows).toEqual([['a', 'b', 'c'], ['1;2', 'x', 'y']]);
  });

  it('détecte le séparateur virgule', () => {
    const rows = parseCsv('a,b,c\n1,2,3\n');
    expect(rows).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
  });

  it('ignore les lignes vides et le BOM', () => {
    const rows = parseCsv('﻿a;b\n\n1;2\n');
    expect(rows).toEqual([['a', 'b'], ['1', '2']]);
  });
});

describe('findColumn / normalizeHeader', () => {
  it('normalise accents et casse', () => {
    expect(normalizeHeader(' Prénom ')).toBe('prenom');
    expect(normalizeHeader('Nom de famille')).toBe('nomdefamille');
  });

  it('trouve une colonne parmi ses variantes', () => {
    expect(findColumn(['Email', 'Prénom', 'Nom'], ['email', 'mail'])).toBe(0);
    expect(findColumn(['mail', 'x'], ['email', 'mail'])).toBe(0);
    expect(findColumn(['x', 'y'], ['email'])).toBe(-1);
  });
});

describe('parseUserImportRows', () => {
  const valid = 'email;prénom;nom;équipe;manager;rôle\n';

  it('rejette un fichier vide', () => {
    const r = parseUserImportRows('');
    expect(r.issues.some((i) => i.code === 'empty')).toBe(true);
  });

  it('exige les colonnes email, prénom, nom', () => {
    const r = parseUserImportRows('email;x\na@b.fr;1\n');
    expect(r.issues.some((i) => i.code === 'missing_column')).toBe(true);
  });

  it('valide une ligne correcte avec équipe et rôle', () => {
    const r = parseUserImportRows(valid + 'alice@acme.fr;Alice;Martin;Ventes;bob@acme.fr;manager\n');
    expect(r.issues).toHaveLength(0);
    expect(r.candidates).toEqual([
      { row: 2, email: 'alice@acme.fr', firstName: 'Alice', lastName: 'Martin', teamName: 'Ventes', managerEmail: 'bob@acme.fr', role: 'MANAGER' },
    ]);
  });

  it('signale un email invalide et un doublon', () => {
    const r = parseUserImportRows(valid + 'pas-un-email;A;B\n' + 'a@b.fr;A;B\n' + 'a@b.fr;A;B\n');
    expect(r.issues.some((i) => i.code === 'invalid_email')).toBe(true);
    expect(r.issues.some((i) => i.code === 'duplicate')).toBe(true);
    expect(r.candidates).toHaveLength(1);
  });

  it('signale un nom manquant', () => {
    const r = parseUserImportRows(valid + 'a@b.fr;;\n');
    expect(r.issues.some((i) => i.code === 'missing_name')).toBe(true);
  });

  it('défaut sur EMPLOYEE sans colonne rôle', () => {
    const r = parseUserImportRows('email;prénom;nom\na@b.fr;A;B\n');
    expect(r.candidates[0].role).toBe('EMPLOYEE');
    expect(r.candidates[0].teamName).toBeNull();
  });

  it('ignore une ligne entièrement vide', () => {
    const r = parseUserImportRows(valid + 'a@b.fr;A;B\n;;;\n');
    expect(r.candidates).toHaveLength(1);
    expect(r.issues).toHaveLength(0);
  });
});
