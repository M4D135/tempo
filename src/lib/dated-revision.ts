/** Les dates civiles sont validées à l'entrée. À date égale, la version la
 * plus élevée gagne ; l'entrée n'est ni triée ni modifiée. */
export function latestDatedRevision<T extends { effectiveFrom: string; version: number }>(
  revisions: readonly T[], date: string, maximumVersion = Infinity,
): T | undefined {
  let selected: T | undefined;
  for (const revision of revisions) {
    if (revision.effectiveFrom > date || revision.version > maximumVersion) continue;
    if (!selected || revision.effectiveFrom > selected.effectiveFrom
      || (revision.effectiveFrom === selected.effectiveFrom && revision.version > selected.version)) selected = revision;
  }
  return selected;
}
