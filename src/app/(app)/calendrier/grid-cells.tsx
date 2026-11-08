// Cases des vues longues (trimestre, semestre, année), rendues à partir d'une
// chaîne de codes : deux lettres par jour (matin, après-midi). Le serveur ne
// transmet ainsi qu'une courte chaîne par personne et les seuls libellés
// d'absence ; le HTML reste un élément par jour, sans enfant.

import type { CSSProperties } from 'react';

const HALF_LABELS: Record<string, string> = {
  e: 'présent',
  a: 'absent',
  t: 'demande en attente de pré-validation',
  n: 'non travaillé',
  o: 'hors équipe',
};

/** Libellé d'une journée quand le serveur n'en a pas fourni (aucune absence ni férié). */
export function genericDayLabel(code: string): string {
  const morning = HALF_LABELS[code[0] ?? 'o'] ?? 'hors équipe';
  const afternoon = HALF_LABELS[code[1] ?? 'o'] ?? 'hors équipe';
  const label = morning === afternoon ? morning : `matin : ${morning} · après-midi : ${afternoon}`;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function colorStyle(color: string | undefined): CSSProperties | undefined {
  return color ? ({ '--c': color } as CSSProperties) : undefined;
}

/** Cases d'une ligne de planning : une cellule de tableau par jour. */
export function DayCells({
  codes,
  labels,
  colors,
}: {
  codes: string;
  /** Libellés des jours avec absence, demande ou férié, par index de jour. */
  labels: Record<number, string>;
  /** Couleur du type d'absence quand la personne n'a pas de couleur propre. */
  colors?: Record<number, string>;
}) {
  const cells = [];
  for (let index = 0; index * 2 < codes.length; index += 1) {
    const code = codes.slice(index * 2, index * 2 + 2);
    cells.push(
      <td
        key={index}
        data-s={code}
        data-pending-leave={code.includes('t') ? '' : undefined}
        title={labels[index] ?? genericDayLabel(code)}
        style={colorStyle(colors?.[index])}
      />,
    );
  }
  return <>{cells}</>;
}

/**
 * Cases d'une ligne de frise compacte. La ligne entière est résumée pour les
 * lecteurs d'écran par le serveur ; les cases restent décoratives, avec une
 * infobulle sur les seuls jours d'absence ou de demande.
 */
export function FriseCells({
  codes,
  labels,
  colors,
  todayIndex,
}: {
  codes: string;
  labels: Record<number, string>;
  colors?: Record<number, string>;
  todayIndex: number;
}) {
  const cells = [];
  for (let index = 0; index * 2 < codes.length; index += 1) {
    const code = codes.slice(index * 2, index * 2 + 2);
    cells.push(
      <i
        key={index}
        data-s={code}
        data-t={index === todayIndex ? '' : undefined}
        data-pending-leave={code.includes('t') ? '' : undefined}
        title={labels[index]}
        style={colorStyle(colors?.[index])}
      />,
    );
  }
  return <>{cells}</>;
}
