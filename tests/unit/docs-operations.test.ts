// Rapport E §11 : la documentation d'exploitation ne conseille plus de
// supprimer le verrou de maintenance, donne le vrai port de la base
// embarquée, liste toutes les tâches et ne promet pas HSTS sans preuve.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { JOB_SCHEDULES } from '@/server/domain/job-schedule';

const read = (path: string) => readFileSync(path, 'utf8');

describe('documentation d’exploitation', () => {
  it('reste fidèle aux scripts et unités du dépôt', () => {
    for (const path of ['docs/maintenance.md', 'src/docs/documents/maintenance.ts']) {
      const text = read(path);
      expect(text).not.toContain('nettoyer `shared/maintenance.lock`');
      expect(text).toContain('Ne jamais supprimer `shared/maintenance.lock`');
      for (const unit of ['tempo-email-outbox', 'tempo-attendance-reminders', 'tempo-backup']) expect(text).toContain(`\`${unit}\``);
      // Lot 17 : le suivi des exécutions et son bandeau sont documentés.
      expect(text).toContain('`JobRun`');
      expect(text).toContain('src/server/domain/job-schedule.ts');
      // Décision 3 : l'alerte d'échec va aux superadministrateurs actifs, qui
      // voient le bandeau ; repli user.manage seulement s'il n'y en a aucun.
      const alert = /Alerte d’échec :[^]*?chaque organisation\./.exec(text.replace(/\s+/g, ' '))?.[0] ?? '';
      expect(alert, path).toContain('superadministrateurs actifs');
      expect(alert, path).toContain('aucun superadministrateur actif sur la plateforme');
      expect(alert, path).toContain('`user.manage`');
    }
    expect(read('scripts/devdb.mjs')).toContain('54330');
    for (const path of ['AGENTS.md', 'docs/architecture.md']) expect(read(path)).not.toContain('54329');
    for (const path of ['docs/security.md', 'src/docs/documents/security.ts']) expect(read(path)).toContain('security_headers');
    expect(read('.env.example')).toContain('staging → tempo_staging');
  });

  // Décision 5, relecture : la procédure de réparation des demandes transférées
  // figure dans le runbook ET dans le centre de documentation intégré, qui en
  // résume les étapes (docs/README.md, « Mettre à jour », point 2).
  it('décrit la réparation des demandes transférées dans le runbook et la documentation intégrée', () => {
    for (const path of ['docs/maintenance.md', 'src/docs/documents/maintenance.ts']) {
      const text = read(path);
      for (const expected of ['scripts/repair-transferred-requests.ts', 'TEMPO_CONFIRM_TRANSFER_REPAIR=prod', '--apply',
        'leave_request.transfer_reverted', 'tempo-backup.service']) expect(text, path).toContain(expected);
    }
  });

  // Relecture croisée de la vague 3 (lot 17) : le tableau des tâches planifiées
  // liste chaque minuteur Tempo du dépôt, et la phrase de supervision nomme les
  // tâches de sauvegarde qui restent hors du suivi JobRun.
  it('liste chaque minuteur Tempo et nomme les tâches de sauvegarde hors suivi', () => {
    const timers = readdirSync('deploy/vps')
      .filter((file) => /^tempo-.*\.timer$/.test(file))
      .map((file) => file.replace(/\.timer$/, ''))
      .sort();
    const tables = {
      'docs/maintenance.md': [...read('docs/maintenance.md').matchAll(/^\| `(tempo-[a-z-]+)` \|/gm)],
      'src/docs/documents/maintenance.ts': [...read('src/docs/documents/maintenance.ts').matchAll(/\['`(tempo-[a-z-]+)`',/g)],
    };
    const shellUnits = Object.values(JOB_SCHEDULES).filter((schedule) => schedule.script === null).map((schedule) => schedule.unit);
    expect(shellUnits).toHaveLength(5);
    for (const [path, rows] of Object.entries(tables)) {
      expect(rows.map((row) => row[1]).sort(), path).toEqual(timers);
      const supervision = /Les cinq tâches techniques[^]*?tempo-alert@[^.]*\./.exec(read(path).replace(/\s+/g, ' '))?.[0] ?? '';
      expect(shellUnits.filter((unit) => !supervision.includes(`\`${unit}\``)), path).toEqual([]);
    }
  });
});
