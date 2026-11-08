// Relecture croisée de la vague 3 (défauts 3 et 18) : le brouillon RGPD sert
// de base au registre et au texte d'information publié. Il ne doit pas
// contredire le code des lots 17 à 19 qu'il décrit.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRIVATE_REASON_READ_ACTION } from '@/server/domain/private-reason';
import { JOB_RUN_RETENTION_DAYS } from '@/server/domain/job-runs';

const doc = () => readFileSync('docs/rgpd.md', 'utf8');

describe('docs/rgpd.md et le code intégré', () => {
  it('décrit la trace de lecture du motif privé au lieu de la dire absente', () => {
    expect(PRIVATE_REASON_READ_ACTION).toBe('leave_request.private_reason_read');
    expect(doc()).not.toMatch(/ne\s+sont\s+pas\s+encore\s+journalisées/);
    expect(doc()).toContain('`leave_request.private_reason_read`');
  });

  it('présente l’export consolidé comme disponible, avec sa trace', () => {
    expect(existsSync('src/app/api/v1/me/export/route.ts')).toBe(true);
    expect(doc()).not.toMatch(/est\s+prévu\s+au\s+lot\s+19/);
    expect(doc()).toContain('`/api/v1/me/export`');
    expect(doc()).toContain('`export.personal`');
  });

  it('nomme les destinataires du décompte de pointage et le suivi des tâches', () => {
    expect(existsSync('src/app/api/v1/exports/pointage/route.ts')).toBe(true);
    expect(existsSync('src/app/api/v1/me/attendance-statement/route.ts')).toBe(true);
    expect(doc()).toContain('`export.attendance`');
    expect(doc()).toContain('`JobRun`');
    expect(JOB_RUN_RETENTION_DAYS).toBe(90);
    expect(doc()).toMatch(/JobRun`?[^\n]*90 jours|90 jours[^\n]*JobRun/);
  });
});
