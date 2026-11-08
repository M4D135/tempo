import { describe, expect, it } from 'vitest';
import { provisionRows, type ProvisionAccount } from '@/server/domain/provision-export';

const user = { id: 'u', email: 'lea@example.test', firstName: 'Léa', lastName: 'Robin' };
const type = { id: 't', code: 'CP', label: 'Congés payés' };
const account = (transactions: ProvisionAccount['transactions']): ProvisionAccount => ({ user, leaveType: type, transactions });

describe('provision à une date d’arrêté', () => {
  it('additionne les exercices d’une même personne sans compter deux fois un report de clôture', () => {
    // Exercice 2026 clos sans plafond : 10 alloués, 3 pris, 7 reportés sur 2027 le 01/01.
    const closed = account([{ type: 'ALLOCATION', quantity: 10 }, { type: 'CONSUMPTION', quantity: -3 }, { type: 'CARRYOVER_OUT', quantity: -7 }]);
    const open = account([{ type: 'CARRYOVER', quantity: 7 }, { type: 'CONSUMPTION', quantity: -2 }]);
    const rows = provisionRows([closed, open], '2027-03-31');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(['lea@example.test', 'Léa Robin', 'CP', 'Congés payés', '2027-03-31', '10.00', '0.00', '0.00', '5.00', '5.00']);
  });
  it('rend une ligne par type et trie par adresse', () => {
    const other = { ...account([{ type: 'ALLOCATION', quantity: 2 }]), user: { ...user, id: 'v', email: 'abel@example.test' } };
    const rtt = { ...account([{ type: 'ALLOCATION', quantity: 5 }]), leaveType: { id: 'r', code: 'RTT', label: 'RTT' } };
    expect(provisionRows([account([{ type: 'ALLOCATION', quantity: 1 }]), rtt, other], '2026-12-31').map((row) => [row[0], row[2]]))
      .toEqual([['abel@example.test', 'CP'], ['lea@example.test', 'CP'], ['lea@example.test', 'RTT']]);
  });
});
