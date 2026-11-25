// Première installation — règles pures : forme, empreinte et comparaison du code
// d'installation, saisie de l'assistant. Le contrat avec l'installateur (même
// empreinte calculée en shell) est joué dans un vrai bash.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  firstRunSetupSchema,
  formatSetupCode,
  generateSetupCode,
  hashSetupCode,
  isSetupCodeHash,
  isSetupOrganizationSlug,
  isWellFormedSetupCode,
  normalizeSetupCode,
  setupCodeMatches,
  SETUP_CODE_ALPHABET,
  SETUP_CODE_LEGACY_LENGTH,
  SETUP_CODE_LENGTH,
} from '@/server/domain/first-run-setup';

const COMMON = path.resolve(__dirname, '../../deploy/linux/lib/common.sh');
const CODE = 'ABCD-EFGH';
// Code à seize symboles affiché par les installations antérieures : toujours valable.
const LEGACY_CODE = 'ABCD-EFGH-JKMN-PQRS';

function shell(script: string) {
  return spawnSync('/bin/bash', ['-c', `source '${COMMON}'; ${script}`], { encoding: 'utf8' });
}

describe('code de première installation', () => {
  it('normalise la casse et les séparateurs sans changer le code', () => {
    expect(normalizeSetupCode('abcd efgh-jkmn_pqrs')).toBe('ABCDEFGHJKMNPQRS');
    expect(formatSetupCode('abcdefgh')).toBe(CODE);
    expect(formatSetupCode('abcdefghjkmnpqrs')).toBe(LEGACY_CODE);
    expect(hashSetupCode('abcd efgh')).toBe(hashSetupCode(CODE));
  });

  it('n’accepte que huit symboles (ou les seize d’une installation antérieure) de l’alphabet sans caractères ambigus', () => {
    expect(isWellFormedSetupCode(CODE)).toBe(true);
    expect(isWellFormedSetupCode(LEGACY_CODE)).toBe(true);
    for (const wrongLength of ['ABCD-EFG', 'ABCD-EFGH-J', 'ABCD-EFGH-JKMN', 'ABCD-EFGH-JKMN-PQR', 'ABCD-EFGH-JKMN-PQRST']) {
      expect(isWellFormedSetupCode(wrongLength), wrongLength).toBe(false);
    }
    // 0, O, 1, I et L n'appartiennent pas à l'alphabet.
    for (const ambiguous of ['0', 'O', '1', 'I', 'L']) {
      expect(isWellFormedSetupCode(`${ambiguous}BCD-EFGH`), ambiguous).toBe(false);
    }
    expect(isWellFormedSetupCode(`${CODE}${' '.repeat(80)}`)).toBe(false);
  });

  it('génère des codes bien formés et différents', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateSetupCode()));
    expect(codes.size).toBe(50);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(isWellFormedSetupCode(code)).toBe(true);
    }
    expect(SETUP_CODE_ALPHABET).toHaveLength(31);
    expect(SETUP_CODE_LENGTH).toBe(8);
    expect(SETUP_CODE_LEGACY_LENGTH).toBe(16);
  });

  it('ne valide que l’empreinte exacte du code', () => {
    const hash = hashSetupCode(CODE);
    expect(hash).toBe(createHash('sha256').update('ABCDEFGH').digest('hex'));
    expect(setupCodeMatches(CODE, hash)).toBe(true);
    expect(setupCodeMatches('abcd efgh', hash)).toBe(true);
    expect(setupCodeMatches('ABCD-EFGJ', hash)).toBe(false);
    // Un code long ne vaut pas pour son début : seul le code entier a cette empreinte.
    expect(setupCodeMatches(LEGACY_CODE, hash)).toBe(false);
    expect(setupCodeMatches(LEGACY_CODE, hashSetupCode(LEGACY_CODE))).toBe(true);
    // Un code mal formé ou une empreinte invalide ne valident jamais rien.
    expect(setupCodeMatches('', hash)).toBe(false);
    expect(setupCodeMatches(CODE, '')).toBe(false);
    expect(setupCodeMatches(CODE, hash.toUpperCase())).toBe(false);
    expect(isSetupCodeHash(hash)).toBe(true);
    expect(isSetupCodeHash(`${hash}0`)).toBe(false);
  });

  it('borne l’identifiant d’organisation comme l’état d’instance', () => {
    expect(isSetupOrganizationSlug('tempo')).toBe(true);
    expect(isSetupOrganizationSlug('atelier-dupont-2')).toBe(true);
    for (const refused of ['ab', '-tempo', 'tempo-', 'Tempo', 'tempo lan', 'a'.repeat(65), undefined]) {
      expect(isSetupOrganizationSlug(refused), String(refused)).toBe(false);
    }
  });
});

describe('contrat avec l’installateur (shell)', () => {
  it('calcule en shell la même empreinte que l’application', () => {
    for (const code of [CODE, 'abcd efgh', LEGACY_CODE, generateSetupCode()]) {
      const viaShell = spawnSync('/bin/bash', ['-c', `source '${COMMON}'; setup_code_hash "$1"`, 'bash', code], { encoding: 'utf8' });
      expect(viaShell.status, viaShell.stderr).toBe(0);
      expect(viaShell.stdout.trim()).toBe(hashSetupCode(code));
    }
    // Sans code : refus, jamais l'empreinte d'une chaîne vide.
    const empty = shell('setup_code_hash ""');
    expect(empty.status).not.toBe(0);
    expect(empty.stdout).toBe('');
  });

  it('génère en shell des codes que l’application juge bien formés', () => {
    for (let index = 0; index < 20; index += 1) {
      const result = shell('generate_setup_code');
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(isWellFormedSetupCode(result.stdout), result.stdout).toBe(true);
    }
  });

  it('refuse en shell un code hors alphabet au lieu d’en rendre l’empreinte', () => {
    for (const refused of ['0000-0000', 'ABCD-EFGH-JKMN', 'ABCD']) {
      const result = spawnSync('/bin/bash', ['-c', `source '${COMMON}'; setup_code_hash "$1"`, 'bash', refused], { encoding: 'utf8' });
      expect(result.status, refused).not.toBe(0);
      expect(result.stdout, refused).toBe('');
    }
  });
});

describe('saisie de l’assistant de première installation', () => {
  const valid = {
    code: CODE,
    organizationName: '  Atelier Dupont  ',
    schoolHolidaysZone: 'B',
    firstName: ' Camille ',
    lastName: 'Martin',
    email: '  Camille.Martin@Atelier.FR ',
    password: 'un-mot-de-passe-solide',
    passwordConfirmation: 'un-mot-de-passe-solide',
  };

  it('accepte une saisie complète et la normalise', () => {
    const parsed = firstRunSetupSchema.parse(valid);
    expect(parsed).toMatchObject({
      organizationName: 'Atelier Dupont',
      firstName: 'Camille',
      email: 'camille.martin@atelier.fr',
      schoolHolidaysZone: 'B',
    });
    // Le mot de passe n'est jamais retouché : ni espaces retirés, ni casse changée.
    expect(firstRunSetupSchema.parse({ ...valid, password: '  Passe Phrase  ', passwordConfirmation: '  Passe Phrase  ' }).password).toBe('  Passe Phrase  ');
  });

  it('laisse le module des vacances scolaires désactivé sur demande', () => {
    expect(firstRunSetupSchema.parse({ ...valid, schoolHolidaysZone: '' }).schoolHolidaysZone).toBe('');
    expect(firstRunSetupSchema.safeParse({ ...valid, schoolHolidaysZone: 'Z' }).success).toBe(false);
  });

  it.each([
    ['mot de passe trop court', { password: 'court', passwordConfirmation: 'court' }, 'au moins 10 caractères'],
    ['confirmation différente', { passwordConfirmation: 'un-autre-mot-de-passe' }, 'identiques'],
    ['adresse invalide', { email: 'camille' }, 'Adresse email invalide'],
    ['organisation vide', { organizationName: '   ' }, 'Nom de l’organisation'],
    ['prénom vide', { firstName: '' }, 'Prénom requis'],
    ['caractère de contrôle', { lastName: 'Mar\u0007tin' }, 'caractères non autorisés'],
  ])('refuse : %s', (_label, patch, message) => {
    const result = firstRunSetupSchema.safeParse({ ...valid, ...patch });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.message).join(' | ')).toContain(message);
  });

  it('borne les longueurs avant tout calcul coûteux', () => {
    expect(firstRunSetupSchema.safeParse({ ...valid, password: 'x'.repeat(201), passwordConfirmation: 'x'.repeat(201) }).success).toBe(false);
    expect(firstRunSetupSchema.safeParse({ ...valid, organizationName: 'x'.repeat(121) }).success).toBe(false);
    expect(firstRunSetupSchema.safeParse({ ...valid, code: 'A'.repeat(65) }).success).toBe(false);
  });
});
