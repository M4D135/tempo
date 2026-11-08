// Provision des congés à une date d'arrêté : toutes les écritures datées au
// plus tard ce jour-là, tous exercices confondus, réservations exclues.
import { summarize, type BalanceTransactionType } from './balance';

export interface ProvisionAccount {
  user: { id: string; email: string; firstName: string; lastName: string };
  leaveType: { id: string; code: string; label: string };
  transactions: { type: BalanceTransactionType; quantity: unknown }[];
}

/** Une ligne par personne et par type : un report de clôture sort d'un
 * exercice et entre dans le suivant le même jour, il ne compte qu'une fois. */
export function provisionRows(accounts: readonly ProvisionAccount[], asOf: string): string[][] {
  const groups = new Map<string, { account: ProvisionAccount; entries: { type: BalanceTransactionType; quantity: number }[] }>();
  for (const account of accounts) {
    const key = `${account.user.id}:${account.leaveType.id}`;
    const group = groups.get(key) ?? { account, entries: [] };
    group.entries.push(...account.transactions.map((row) => ({ type: row.type, quantity: Number(row.quantity) })));
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((a, b) => a.account.user.email.localeCompare(b.account.user.email) || a.account.leaveType.code.localeCompare(b.account.leaveType.code))
    .map(({ account, entries }) => {
      const s = summarize(entries);
      return [account.user.email, `${account.user.firstName} ${account.user.lastName}`, account.leaveType.code, account.leaveType.label, asOf,
        (s.entitled - s.carriedOut).toFixed(2), s.adjusted.toFixed(2), s.reserved.toFixed(2), s.consumed.toFixed(2), s.available.toFixed(2)];
    });
}
