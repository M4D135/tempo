// Constat U4 : la saisie soumise est gardée, sans mot de passe ni champ interne.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { submittedValues } from '@/lib/form-values';

describe('saisie conservée après une erreur serveur', () => {
  it('garde les champs texte et retire mots de passe et champs internes de React', () => {
    const data = new FormData();
    data.set('email', 'lea@example.test'); data.set('password', 'secret'); data.set('reason', 'Justification longue');
    data.set('$ACTION_ID_abc', 'x'); data.set('file', new File(['x'], 'a.txt'));
    expect(submittedValues(data)).toEqual({ email: 'lea@example.test', reason: 'Justification longue' });
  });

  it('les quatre formulaires cités réinjectent la saisie', () => {
    for (const file of ['src/app/(app)/pointage/attendance-form.tsx', 'src/app/(public)/demande-compte/request-form.tsx', 'src/app/(public)/login/login-form.tsx', 'src/app/(app)/equipe/absences/recording-form.tsx']) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain('submittedValues(data)');
      expect(source).toContain('useRestoreFields(formRef, state.values)');
    }
  });
});
