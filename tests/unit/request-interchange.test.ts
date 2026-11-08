import { describe, expect, it } from 'vitest';
import { buildRequestsInterchangeCsv, parseExportPeriod, REQUEST_INTERCHANGE_COLUMNS, requestInterchangeRecord,
  type RequestInterchangeInput } from '@/server/domain/request-interchange';
import { buildCsv, buildInteropCsv, decodeInteropCsvValue } from '@/lib/csv';
import { readSemicolonCsv } from '../helpers/csv';

const input: RequestInterchangeInput = {
  id: 'request-stable', userId: 'user-stable', userEmail: 'synthetic@example.invalid',
  userFirstName: 'Éloïse; "Test"', userLastName: 'Ligne\nDeux', leaveTypeCode: 'CP',
  startDate: '2026-12-31', startPart: 'AFTERNOON', endDate: '2027-01-04', endPart: 'MORNING',
  chargedDays: 1.5, status: 'SHORTEN_PENDING', version: 7,
  submittedAtUtc: '2026-10-25T01:30:00.000Z', updatedAtUtc: '2026-10-25T02:30:00.000Z',
};

describe('contrat demandes interop-v1', () => {
  it('préserve identifiants, version, dates civiles, demi-journées et instants UTC', () => {
    const [headers, row] = readSemicolonCsv(buildRequestsInterchangeCsv([input]));
    expect(headers).toEqual([...REQUEST_INTERCHANGE_COLUMNS]);
    const record = Object.fromEntries(headers.map((header, i) => [header, decodeInteropCsvValue(row[i])]));
    expect(record).toEqual({
      format_version: 'tempo.requests.v1', request_id: 'request-stable', user_id: 'user-stable',
      user_email: input.userEmail, user_first_name: input.userFirstName, user_last_name: input.userLastName,
      leave_type_code: 'CP', start_date: '2026-12-31', start_part: 'AFTERNOON',
      end_date: '2027-01-04', end_part: 'MORNING', charged_days: '1.5', status: 'SHORTEN_PENDING',
      request_version: '7', submitted_at_utc: input.submittedAtUtc, updated_at_utc: input.updatedAtUtc,
    });
    expect(buildRequestsInterchangeCsv([input])).toBe(buildRequestsInterchangeCsv([input]));
  });
  it.each(['=SUM(A1:A3)', '+1+1', '-1+1', '@SUM(A1)', '\t=cmd', '\r=cmd', '\n=cmd', "'Texte", "''Texte", '   =cmd', '\u00a0@cmd', 'Été;"Oui"\r\nSuite', '0012'])(
    'protège une cellule et restitue son texte exact : %j', (original) => {
      const rows = readSemicolonCsv(buildInteropCsv(['value'], [[original]]));
      expect(decodeInteropCsvValue(rows[1][0])).toBe(original);
      if (/^[=+\-@\t\r\n']|^\s+[=+\-@]/u.test(original)) expect(rows[1][0]).toBe(`'${original}`);
    },
  );
  it('ne change pas le format historique par défaut', () => {
    expect(buildCsv(['Nom', 'Jours'], [['=Test', '1,5']])).toBe('\uFEFFNom;Jours\r\n\'=Test;1,5\r\n');
  });
  it('décrit aussi le fichier vide et rejette les valeurs civiles invalides', () => {
    expect(readSemicolonCsv(buildRequestsInterchangeCsv([]))).toEqual([[...REQUEST_INTERCHANGE_COLUMNS]]);
    expect(() => requestInterchangeRecord({ ...input, startDate: '2026-02-30' })).toThrow();
    expect(() => requestInterchangeRecord({ ...input, chargedDays: NaN })).toThrow();
  });
  it.each(['du=2026-02-30', 'du=2027-01-01&au=2026-01-01', 'annee=../../test', 'annee=2026&du=2027-01-01'])(
    'refuse un filtre invalide au lieu de l’ignorer : %s', (query) => {
      expect(parseExportPeriod(new URLSearchParams(query), true)).toBeNull();
    },
  );
  it('applique des bornes inclusives et conserve le filtre historique par année de début', () => {
    expect(parseExportPeriod(new URLSearchParams('annee=2026'), true)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(parseExportPeriod(new URLSearchParams('annee=2026&du=2026-04-01'), true)).toEqual({ from: '2026-04-01', to: '2026-12-31' });
    expect(parseExportPeriod(new URLSearchParams('du=2024-02-29&au=2024-02-29'))).toEqual({ from: '2024-02-29', to: '2024-02-29' });
  });
});
