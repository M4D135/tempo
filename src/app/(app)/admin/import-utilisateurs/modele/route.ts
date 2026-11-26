// Modèle Excel de l'import d'utilisateurs : une feuille « Utilisateurs » aux
// titres attendus, et une feuille « Aide » qui dit quoi mettre dans chaque
// colonne. Réservé aux personnes qui peuvent importer (mêmes deux permissions).

import ExcelJS from 'exceljs';
import { handleApi } from '@/server/api';
import { requireAllPermissions } from '@/server/acl/engine';

const COLUMNS = [
  { header: 'Email', width: 36, help: 'Obligatoire. Adresse de connexion de la personne, unique dans le fichier.' },
  { header: 'Prénom', width: 20, help: 'Obligatoire.' },
  { header: 'Nom', width: 24, help: 'Obligatoire.' },
  { header: 'Équipe', width: 24, help: 'Facultatif. Nom exact d’une équipe déjà créée dans Tempo ; une équipe inconnue laisse la personne sans équipe.' },
  { header: 'Manager', width: 36, help: 'Facultatif. Email du responsable, présent dans ce fichier ou déjà dans Tempo.' },
  { header: 'Rôle', width: 18, help: 'Facultatif. Employé (par défaut), Manager, Administrateur ou Auditeur.' },
] as const;

export const GET = handleApi(async () => {
  await requireAllPermissions(['user.manage', 'role.manage']);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Tempo';
  const sheet = workbook.addWorksheet('Utilisateurs', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = COLUMNS.map(({ header, width }) => ({ header, width }));
  sheet.getRow(1).font = { bold: true };

  const help = workbook.addWorksheet('Aide');
  help.columns = [{ width: 18 }, { width: 100 }];
  help.addRow(['Import d’utilisateurs dans Tempo']).font = { bold: true };
  help.addRow(['Remplissez la feuille « Utilisateurs », une personne par ligne, sans modifier ses titres. Cette feuille « Aide » n’est pas lue.']);
  help.addRow([]);
  for (const { header, help: text } of COLUMNS) help.addRow([header, text]);
  help.addRow([]);
  help.addRow(['À savoir', 'Les personnes déjà présentes dans Tempo (même email) sont ignorées. Un mot de passe provisoire est créé pour chaque nouveau compte et affiché une seule fois après l’import.']);
  help.getColumn(2).alignment = { wrapText: true, vertical: 'top' };

  const buffer = await workbook.xlsx.writeBuffer();
  return new Response(buffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="modele-import-utilisateurs.xlsx"',
      'Cache-Control': 'no-store',
    },
  });
});
