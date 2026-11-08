import type { AccrualCatchupInput } from '../src/server/domain/accrual';

export function parseAccrualCatchupOptions(args: string[]) {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const flags = new Set(['--organization', '--actor', '--from', '--to', '--user', '--leave-type', '--confirm-hash', '--confirm-env']);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (values.has(flag) || switches.has(flag)) throw new Error(`Option répétée : ${flag}`);
    if (flag === '--apply' || flag === '--dry-run') { switches.add(flag); continue; }
    if (!flags.has(flag)) throw new Error(`Option inconnue : ${flag}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Valeur manquante pour ${flag}`);
    values.set(flag, value);
  }
  for (const flag of ['--organization', '--actor', '--from']) if (!values.has(flag)) throw new Error(`Option obligatoire : ${flag}`);
  if (switches.has('--apply') && switches.has('--dry-run')) throw new Error('Choisissez --dry-run ou --apply.');
  const apply = switches.has('--apply');
  if (apply && (!/^[a-f0-9]{64}$/.test(values.get('--confirm-hash') ?? '') || !['dev', 'staging', 'prod'].includes(values.get('--confirm-env') ?? ''))) {
    throw new Error('--apply demande --confirm-hash reçu dans l’aperçu et --confirm-env dev|staging|prod.');
  }
  if (!apply && (values.has('--confirm-hash') || values.has('--confirm-env'))) throw new Error('Les confirmations s’utilisent uniquement avec --apply.');
  const input: AccrualCatchupInput = { fromMonth: values.get('--from')!, toMonth: values.get('--to') ?? values.get('--from')!,
    ...(values.has('--user') ? { userId: values.get('--user') } : {}), ...(values.has('--leave-type') ? { leaveTypeId: values.get('--leave-type') } : {}) };
  return { organizationId: values.get('--organization')!, actorId: values.get('--actor')!, input, apply,
    approval: { hash: values.get('--confirm-hash') ?? '', environment: values.get('--confirm-env') ?? '', confirmed: apply } };
}
