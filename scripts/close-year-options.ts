export function parseCloseYearOptions(argv: string[]) {
  let year: number | null = null, orgId: string | null = null, dryRun = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--dry-run' && !dryRun) dryRun = true;
    else if (arg === '--org' && !orgId && argv[index + 1] && !argv[index + 1].startsWith('-')) orgId = argv[++index];
    else if (/^\d{4}$/.test(arg) && year === null && Number(arg) >= 2000 && Number(arg) <= 2100) year = Number(arg);
    else throw new Error('Usage : close-year.ts [année de début 2000..2100] [--dry-run] [--org identifiant]');
  }
  return { year, orgId, dryRun };
}
