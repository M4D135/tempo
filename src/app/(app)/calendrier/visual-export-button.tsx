'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Eye, FileDown } from 'lucide-react';
import { Modal } from '@/components/modal';
import { Alert, Button, cn } from '@/components/ui';
import { diffDays, formatRangeFr, isValidISODate, isoWeekday } from '@/lib/dates';
import {
  VISUAL_EXPORT_LAYOUTS,
  buildVisualExportQuery,
  normalizeVisualExportSearch,
  resolveVisualExportTeam,
  validVisualExportPeriod,
  visualExportFilename,
  type VisualExportFormat,
  type VisualExportLayout,
  type VisualExportQueryInput,
  type VisualExportSnapshot,
} from '@/server/domain/calendar-visual-export';
import {
  FRAME,
  MAX_PERIOD_LAYOUT_DAYS,
  PAPER,
  PDF_RENDER_SCALE,
  buildVisualExportLegend,
  cellDisplay,
  exportPresets,
  holidayLegendText,
  planVisualExport,
  type CellDisplay,
  type ExportPage,
  type ExportPlan,
  type LegendSwatch,
} from '@/server/domain/calendar-visual-pagination';

// ── Rendu (canvas → PDF/PNG), entièrement dans le navigateur ────────────────
// Les couleurs ci-dessous sont celles du document imprimé (fond blanc), pas
// celles de l'interface : elles ne dépendent pas du thème clair/sombre.

const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const INK = {
  text: '#1c1c22',
  muted: '#55555f',
  faint: '#8a8a93',
  line: '#e2e2e8',
  strongLine: '#b4b4c0',
  groupBg: '#ececf1',
  present: '#3f8f5f',
  privateBg: '#f3d6d5',
  privateFg: '#7d2a27',
  nonWorkingBg: '#efeff2',
  nonWorkingFg: '#8a8a93',
  holidayBg: '#f7e4a8',
  holidayFg: '#6e540f',
  weekendHeader: '#e3e6ef',
  weekendTint: 'rgba(60, 70, 115, 0.07)',
  outsideBg: '#fafafa',
  outsideHatch: '#c4c4cc',
  unknownBg: '#efeff2',
  provisional: '#94650a',
  provisionalBg: '#fff3d6',
  defaultType: '#5b5bd6',
} as const;

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const WEEKDAYS = ['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'];
const WEEKDAY_INITIALS = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];

function font(weight: number, size: number): string {
  return `${weight} ${size}px ${FONT_FAMILY}`;
}

function capitalize(text: string): string {
  return text ? text[0].toLocaleUpperCase('fr') + text.slice(1) : text;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = [...text];
  while (chars.length > 1 && ctx.measureText(`${chars.join('')}…`).width > maxWidth) chars.pop();
  return `${chars.join('').trimEnd()}…`;
}

function tint(hex: string, strength: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) => {
    const c = (value >> shift) & 0xff;
    return Math.round(255 - (255 - c) * strength);
  };
  return `rgb(${channel(16)}, ${channel(8)}, ${channel(0)})`;
}

interface TypeInk {
  bg: string;
  border: string;
}

function typeInks(snapshot: VisualExportSnapshot): Map<string, TypeInk> {
  return new Map(snapshot.leaveTypes.map((type) => {
    const color = type.color ?? INK.defaultType;
    return [type.code, { bg: tint(color, 0.34), border: color }];
  }));
}

type DayIndex = Map<string, Map<string, { morning: string; afternoon: string }>>;

function buildDayIndex(snapshot: VisualExportSnapshot): DayIndex {
  const index: DayIndex = new Map();
  for (const group of snapshot.groups) {
    for (const member of group.members) {
      index.set(member.id, new Map(member.days.map((day) => [day.date, { morning: day.morning, afternoon: day.afternoon }])));
    }
  }
  return index;
}

function hatch(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string, spacing: number, lineWidth: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (let offset = -h; offset < w; offset += spacing) {
    ctx.moveTo(x + offset, y + h);
    ctx.lineTo(x + offset + h, y);
  }
  ctx.stroke();
  ctx.restore();
}

function drawCode(ctx: CanvasRenderingContext2D, code: string, x: number, y: number, w: number, h: number, color: string, maxSize: number): void {
  if (!code || w < 4) return;
  let size = Math.min(maxSize, h * 0.5);
  ctx.font = font(700, size);
  while (size > 4.5 && ctx.measureText(code).width > w - 2) {
    size -= 0.5;
    ctx.font = font(700, size);
  }
  if (ctx.measureText(code).width > w - 1) return; // la couleur et la légende suffisent
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.fillText(code, x + w / 2, y + h / 2 + 0.5);
  ctx.textAlign = 'left';
}

function absenceFill(display: CellDisplay, inks: Map<string, TypeInk>): TypeInk & { fg: string } {
  const typeInk = display.typeCode ? inks.get(display.typeCode) : undefined;
  if (typeInk) return { ...typeInk, fg: INK.text };
  return { bg: INK.privateBg, border: INK.privateFg, fg: INK.privateFg };
}

function drawHalf(ctx: CanvasRenderingContext2D, value: string, x: number, y: number, w: number, h: number, inks: Map<string, TypeInk>, codeSize: number): void {
  const display = cellDisplay(value);
  switch (display.kind) {
    case 'present': {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = INK.present;
      ctx.beginPath();
      ctx.arc(x + w / 2, y + h / 2, Math.max(0.6, Math.min(1.7, w / 5)), 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    case 'nonWorking':
      ctx.fillStyle = INK.nonWorkingBg;
      ctx.fillRect(x, y, w, h);
      drawCode(ctx, display.code, x, y, w, h, INK.nonWorkingFg, codeSize);
      return;
    case 'holiday':
      ctx.fillStyle = INK.holidayBg;
      ctx.fillRect(x, y, w, h);
      drawCode(ctx, display.code, x, y, w, h, INK.holidayFg, codeSize);
      return;
    case 'outside':
      ctx.fillStyle = INK.outsideBg;
      ctx.fillRect(x, y, w, h);
      hatch(ctx, x, y, w, h, INK.outsideHatch, 3, 0.6);
      return;
    case 'absent': {
      const fill = absenceFill(display, inks);
      ctx.fillStyle = fill.bg;
      ctx.fillRect(x, y, w, h);
      drawCode(ctx, display.code, x, y, w, h, fill.fg, codeSize);
      return;
    }
    case 'pending': {
      const fill = absenceFill(display, inks);
      ctx.fillStyle = fill.bg;
      ctx.fillRect(x, y, w, h);
      hatch(ctx, x, y, w, h, 'rgba(255, 255, 255, 0.8)', 3, 1.1);
      ctx.save();
      ctx.setLineDash([1.6, 1.2]);
      ctx.strokeStyle = INK.provisional;
      ctx.lineWidth = 0.8;
      ctx.strokeRect(x + 0.6, y + 0.6, w - 1.2, h - 1.2);
      ctx.restore();
      drawCode(ctx, display.code, x, y, w, h, fill.fg, codeSize);
      if (w >= 16 && h >= 13) {
        ctx.font = font(800, 4.8);
        ctx.fillStyle = INK.provisional;
        ctx.textAlign = 'right';
        ctx.fillText('NV', x + w - 1.5, y + 3.6);
        ctx.textAlign = 'left';
      }
      return;
    }
    default:
      ctx.fillStyle = INK.unknownBg;
      ctx.fillRect(x, y, w, h);
      drawCode(ctx, display.code, x, y, w, h, INK.faint, codeSize);
  }
}

function drawSwatch(ctx: CanvasRenderingContext2D, swatch: LegendSwatch, x: number, y: number, size: number, inks: Map<string, TypeInk>): void {
  const box = (fill: string, stroke: string = INK.strongLine) => {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, size, size);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 0.6;
    ctx.strokeRect(x, y, size, size);
  };
  switch (swatch.kind) {
    case 'halves':
      box('#ffffff');
      ctx.beginPath();
      ctx.moveTo(x + size / 2, y);
      ctx.lineTo(x + size / 2, y + size);
      ctx.stroke();
      return;
    case 'present':
      box('#ffffff');
      ctx.fillStyle = INK.present;
      ctx.beginPath();
      ctx.arc(x + size / 2, y + size / 2, 1.6, 0, Math.PI * 2);
      ctx.fill();
      return;
    case 'type': {
      const ink = inks.get(swatch.code);
      box(ink?.bg ?? tint(INK.defaultType, 0.34), ink?.border ?? INK.defaultType);
      return;
    }
    case 'private':
      box(INK.privateBg, INK.privateFg);
      return;
    case 'pending':
      box(tint(INK.defaultType, 0.2));
      hatch(ctx, x, y, size, size, 'rgba(255, 255, 255, 0.85)', 2.5, 1);
      ctx.save();
      ctx.setLineDash([1.4, 1]);
      ctx.strokeStyle = INK.provisional;
      ctx.lineWidth = 0.8;
      ctx.strokeRect(x + 0.4, y + 0.4, size - 0.8, size - 0.8);
      ctx.restore();
      return;
    case 'holiday':
      box(INK.holidayBg);
      return;
    case 'weekend':
      box(INK.weekendHeader);
      return;
    case 'nonWorking':
      box(INK.nonWorkingBg);
      return;
    case 'outside':
      box(INK.outsideBg);
      hatch(ctx, x, y, size, size, INK.outsideHatch, 2.5, 0.6);
      return;
    case 'temporary':
      ctx.strokeStyle = INK.faint;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x + size / 2, y + size / 2, 2.6, 0, Math.PI * 2);
      ctx.stroke();
      return;
    default:
      box(INK.unknownBg);
  }
}

interface RenderContext {
  plan: ExportPlan;
  snapshot: VisualExportSnapshot;
  dayIndex: DayIndex;
  inks: Map<string, TypeInk>;
}

function pageSubtitle(snapshot: VisualExportSnapshot, page: ExportPage): string {
  const first = page.days[0];
  const last = page.days[page.days.length - 1];
  const { meta } = snapshot;
  const parts = [capitalize(formatRangeFr(first, last)), meta.stateLabel];
  if (first !== meta.dateRange.start || last !== meta.dateRange.end) {
    parts.push(`période exportée ${formatRangeFr(meta.dateRange.start, meta.dateRange.end)}`);
  }
  if (meta.filters.search) parts.push(`filtre : nom contenant « ${meta.filters.search} »`);
  if (meta.filters.pendingOnly) parts.push('filtre : personnes avec une demande en attente');
  if (!meta.includePending) parts.push('demandes en attente non incluses');
  return parts.join(' · ');
}

function renderPageCanvas(context: RenderContext, page: ExportPage, scale: number): HTMLCanvasElement {
  const { plan, snapshot, dayIndex, inks } = context;
  const g = plan.geometry;
  const width = g.width;
  const height = page.height;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Le rendu graphique est indisponible sur ce navigateur.');
  ctx.scale(scale, scale);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  const x0 = g.margin;
  const contentWidth = width - g.margin * 2;
  const gridX = x0 + g.nameCol;
  const tableWidth = g.nameCol + page.days.length * g.dayCol;
  const half = g.dayCol / 2;

  // Titre, badge « Document provisoire », sous-titre avec la date d'état.
  let badgeWidth = 0;
  if (snapshot.meta.provisional) {
    ctx.font = font(700, 9);
    const label = 'Document provisoire';
    badgeWidth = ctx.measureText(label).width + 12;
    const bx = width - g.margin - badgeWidth;
    ctx.fillStyle = INK.provisionalBg;
    ctx.fillRect(bx, g.margin, badgeWidth, 16);
    ctx.strokeStyle = INK.provisional;
    ctx.lineWidth = 1;
    ctx.strokeRect(bx, g.margin, badgeWidth, 16);
    ctx.fillStyle = INK.provisional;
    ctx.fillText(label, bx + 6, g.margin + 8.5);
  }
  ctx.font = font(700, 13);
  ctx.fillStyle = INK.text;
  ctx.fillText(fitText(ctx, `Calendrier · ${snapshot.meta.scopeLabel}`, contentWidth - badgeWidth - 12), x0, g.margin + 8);
  ctx.font = font(400, 8);
  ctx.fillStyle = INK.muted;
  ctx.fillText(fitText(ctx, pageSubtitle(snapshot, page), contentWidth), x0, g.margin + 26);

  // En-tête des jours : mois, jours, demi-journées.
  const headerY = g.margin + g.titleHeight;
  const monthRow = 12;
  const dayRowY = headerY + monthRow;
  const dayRowHeight = g.dayHeaderHeight - monthRow;
  // Fonds d'abord (un libellé débordant n'est jamais recouvert), libellés ensuite.
  page.days.forEach((date, di) => {
    const holiday = plan.holidays.has(date);
    if (holiday || isoWeekday(date) >= 6) {
      ctx.fillStyle = holiday ? INK.holidayBg : INK.weekendHeader;
      ctx.fillRect(gridX + di * g.dayCol, dayRowY, g.dayCol, dayRowHeight);
    }
  });
  page.days.forEach((date, di) => {
    const colX = gridX + di * g.dayCol;
    const weekday = isoWeekday(date);
    ctx.fillStyle = INK.muted;
    ctx.textAlign = 'center';
    const dayNumber = String(Number(date.slice(8)));
    if (g.dayLabel === 'full') {
      ctx.font = font(600, 8);
      ctx.fillText(`${WEEKDAYS[weekday - 1]} ${dayNumber}`, colX + g.dayCol / 2, dayRowY + 7);
      ctx.font = font(500, 6.5);
      ctx.fillStyle = INK.faint;
      ctx.fillText('M', colX + half / 2, dayRowY + 19);
      ctx.fillText('A', colX + half + half / 2, dayRowY + 19);
    } else if (g.dayLabel === 'short') {
      ctx.font = font(600, 7);
      ctx.fillText(dayNumber, colX + g.dayCol / 2, dayRowY + 6);
      ctx.font = font(500, 6);
      ctx.fillStyle = INK.faint;
      ctx.fillText(WEEKDAY_INITIALS[weekday - 1], colX + g.dayCol / 2, dayRowY + 15);
    } else if (weekday === 1 || di === 0) {
      ctx.font = font(600, 6);
      ctx.textAlign = 'left';
      ctx.fillText(dayNumber, colX + 1, dayRowY + 6);
    }
    ctx.textAlign = 'left';
  });
  // Ligne des mois (libellé complet, abrégé ou rien selon la place).
  let runStart = 0;
  for (let di = 1; di <= page.days.length; di += 1) {
    if (di < page.days.length && page.days[di].slice(0, 7) === page.days[runStart].slice(0, 7)) continue;
    const date = page.days[runStart];
    const month = Number(date.slice(5, 7)) - 1;
    const runX = gridX + runStart * g.dayCol;
    const runWidth = (di - runStart) * g.dayCol;
    ctx.font = font(600, 7.5);
    ctx.fillStyle = INK.text;
    const full = `${capitalize(MONTHS[month])} ${date.slice(0, 4)}`;
    const label = ctx.measureText(full).width <= runWidth - 4 ? full : ctx.measureText(MONTHS_SHORT[month]).width <= runWidth - 4 ? MONTHS_SHORT[month] : '';
    if (label) ctx.fillText(label, runX + 2, headerY + monthRow / 2);
    if (runStart > 0) {
      ctx.strokeStyle = INK.strongLine;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(runX, headerY);
      ctx.lineTo(runX, headerY + monthRow);
      ctx.stroke();
    }
    runStart = di;
  }
  ctx.font = font(600, 8);
  ctx.fillStyle = INK.muted;
  ctx.fillText('Personne', x0 + 4, dayRowY + Math.min(7, dayRowHeight / 2));

  // Lignes : en-têtes d'équipe (répétés en haut de page) et personnes.
  const nameSize = Math.min(9, g.rowHeight * 0.46);
  const codeSize = Math.min(8, g.rowHeight * 0.42);
  let y = headerY + g.dayHeaderHeight;
  for (const item of page.items) {
    if (item.kind === 'group') {
      ctx.fillStyle = INK.groupBg;
      ctx.fillRect(x0, y, tableWidth, g.groupHeaderHeight);
      ctx.font = font(700, Math.min(9, g.groupHeaderHeight * 0.55));
      ctx.fillStyle = INK.text;
      ctx.fillText(fitText(ctx, item.continued ? `${item.name} (suite)` : item.name, tableWidth - 8), x0 + 4, y + g.groupHeaderHeight / 2);
      y += g.groupHeaderHeight;
      continue;
    }
    const row = plan.rows[item.row];
    ctx.font = font(500, nameSize);
    ctx.fillStyle = INK.text;
    const name = fitText(ctx, row.name, g.nameCol - 8 - (row.temporaryContract ? 10 : 0));
    ctx.fillText(name, x0 + 4, y + g.rowHeight / 2);
    if (row.temporaryContract) {
      ctx.strokeStyle = INK.faint;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x0 + 4 + ctx.measureText(name).width + 6, y + g.rowHeight / 2, 2.4, 0, Math.PI * 2);
      ctx.stroke();
    }
    const byDate = dayIndex.get(row.memberId);
    page.days.forEach((date, di) => {
      const colX = gridX + di * g.dayCol;
      const value = byDate?.get(date);
      drawHalf(ctx, value?.morning ?? 'inconnu', colX, y, half, g.rowHeight, inks, codeSize);
      drawHalf(ctx, value?.afternoon ?? 'inconnu', colX + half, y, half, g.rowHeight, inks, codeSize);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.07)';
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(colX + half, y);
      ctx.lineTo(colX + half, y + g.rowHeight);
      ctx.stroke();
    });
    ctx.strokeStyle = INK.line;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(x0, y + g.rowHeight);
    ctx.lineTo(x0 + tableWidth, y + g.rowHeight);
    ctx.stroke();
    y += g.rowHeight;
  }
  const gridBottom = y;

  // Week-ends teintés, séparateurs de jours et de semaines, cadre.
  page.days.forEach((date, di) => {
    const colX = gridX + di * g.dayCol;
    if (isoWeekday(date) >= 6) {
      ctx.fillStyle = INK.weekendTint;
      ctx.fillRect(colX, headerY + g.dayHeaderHeight, g.dayCol, gridBottom - headerY - g.dayHeaderHeight);
    }
    const monday = isoWeekday(date) === 1 && di > 0;
    ctx.strokeStyle = monday ? INK.strongLine : INK.line;
    ctx.lineWidth = monday ? 0.9 : 0.5;
    ctx.beginPath();
    ctx.moveTo(colX, dayRowY);
    ctx.lineTo(colX, gridBottom);
    ctx.stroke();
  });
  ctx.strokeStyle = INK.strongLine;
  ctx.lineWidth = 0.8;
  ctx.strokeRect(x0, headerY, tableWidth, gridBottom - headerY);
  ctx.beginPath();
  ctx.moveTo(x0, headerY + g.dayHeaderHeight);
  ctx.lineTo(x0 + tableWidth, headerY + g.dayHeaderHeight);
  ctx.moveTo(gridX, headerY);
  ctx.lineTo(gridX, gridBottom);
  ctx.stroke();

  // Légende complète, identique sur chaque page, puis les fériés de la page.
  const legendTop = height - g.margin - g.footerHeight - plan.legend.height + FRAME.legendGap;
  ctx.font = font(400, FRAME.legendFontSize);
  plan.legend.lines.forEach((line, li) => {
    const lineY = legendTop + li * FRAME.legendLineHeight + FRAME.legendLineHeight / 2;
    for (const item of line) {
      drawSwatch(ctx, item.entry.swatch, x0 + item.x, lineY - FRAME.legendSwatch / 2, FRAME.legendSwatch, inks);
      ctx.font = font(400, FRAME.legendFontSize);
      ctx.fillStyle = INK.text;
      ctx.fillText(item.text, x0 + item.x + FRAME.legendSwatch + 4, lineY + 0.5);
    }
  });
  if (plan.legend.holidayLine) {
    const lineY = legendTop + plan.legend.lines.length * FRAME.legendLineHeight + FRAME.legendLineHeight / 2;
    ctx.font = font(400, FRAME.legendFontSize);
    ctx.fillStyle = INK.muted;
    const text = holidayLegendText(plan.holidays, page.days, contentWidth) ?? 'Jours fériés : aucun sur ces dates';
    ctx.fillText(fitText(ctx, text, contentWidth), x0, lineY + 0.5);
  }

  // Pied de page.
  const footerY = height - g.margin - g.footerHeight / 2 + 2;
  ctx.font = font(400, 7);
  ctx.fillStyle = INK.faint;
  ctx.fillText('Tempo · document interne · types d’absence confidentiels et motifs jamais exportés', x0, footerY);
  if (plan.format === 'pdf') {
    ctx.font = font(600, 7.5);
    ctx.fillStyle = INK.muted;
    ctx.textAlign = 'right';
    ctx.fillText(`Page ${page.index + 1} / ${page.total}`, width - g.margin, footerY);
    ctx.textAlign = 'left';
  }
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Rendu de l’image impossible : réduisez la période.'))), type);
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Génération annulée.', 'AbortError');
}

async function renderPdf(context: RenderContext, signal: AbortSignal, onProgress: (done: number) => void): Promise<Blob> {
  const { PDFDocument } = await import('pdf-lib');
  const { plan, snapshot } = context;
  const paper = PAPER[plan.geometry.paper ?? 'A4'];
  const range = formatRangeFr(snapshot.meta.dateRange.start, snapshot.meta.dateRange.end);
  const doc = await PDFDocument.create();
  doc.setTitle(`Calendrier · ${snapshot.meta.scopeLabel} · ${range}`, { showInWindowTitleBar: true });
  doc.setSubject([
    `${capitalize(range)}.`,
    `${snapshot.meta.stateLabel}.`,
    snapshot.meta.provisional ? 'Document provisoire : des demandes en attente de pré-validation sont incluses.' : '',
    `Légende : ${buildVisualExportLegend(snapshot).map((entry) => entry.text).join(' ; ')}.`,
  ].filter(Boolean).join(' '));
  doc.setLanguage('fr-FR');
  doc.setCreator('Tempo');
  doc.setProducer('Tempo');
  doc.setCreationDate(new Date(snapshot.meta.generatedAt));
  for (const page of plan.pages) {
    throwIfAborted(signal);
    const canvas = renderPageCanvas(context, page, PDF_RENDER_SCALE);
    const png = await canvasToBlob(canvas, 'image/png');
    canvas.width = 0;
    canvas.height = 0;
    throwIfAborted(signal);
    const image = await doc.embedPng(new Uint8Array(await png.arrayBuffer()));
    const pdfPage = doc.addPage([paper.width, paper.height]);
    pdfPage.drawImage(image, { x: 0, y: 0, width: paper.width, height: paper.height });
    onProgress(page.index + 1);
    await nextFrame();
  }
  throwIfAborted(signal);
  const saved = await doc.save();
  return new Blob([saved as unknown as BlobPart], { type: 'application/pdf' });
}

async function renderPng(context: RenderContext, signal: AbortSignal): Promise<Blob> {
  const page = context.plan.pages[0];
  const scale = context.plan.png?.scale;
  if (!page || !scale) throw new Error('Image trop grande pour un PNG : choisissez le PDF ou une période plus courte.');
  await nextFrame();
  throwIfAborted(signal);
  const canvas = renderPageCanvas(context, page, scale);
  const blob = await canvasToBlob(canvas, 'image/png');
  canvas.width = 0;
  canvas.height = 0;
  return blob;
}

function triggerDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4_000);
}

async function problemDetail(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { detail?: string; title?: string } | null;
  return body?.detail ?? body?.title ?? fallback;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString('fr-FR')} ${count > 1 ? pluralForm : singular}`;
}

// ── Boîte de dialogue ───────────────────────────────────────────────────────

/** Filtres affichés à l'écran, que l'export reprend par défaut. */
export interface CalendarVisualExportFilters {
  /** Recherche par nom saisie dans le calendrier. */
  search?: string;
  /** Filtre « personnes avec une demande en attente de pré-validation ». */
  pendingOnly?: boolean;
  /** Équipe affichée, ou « toutes » quand l'écran montre toutes les équipes. */
  team?: string | null;
}

type Phase = 'idle' | 'preparing' | 'generating';

interface Prepared {
  snapshot: VisualExportSnapshot;
  request: VisualExportQueryInput;
}

function recommendedLayout(start: string, end: string): VisualExportLayout {
  if (!isValidISODate(start) || !isValidISODate(end) || end < start) return 'detailed';
  return diffDays(start, end) + 1 <= 21 ? 'detailed' : 'month';
}

export function CalendarVisualExportButton({
  start,
  end,
  teamId,
  scopeLabel,
  filters,
}: {
  start: string;
  end: string;
  teamId: string | null;
  scopeLabel: string;
  filters?: CalendarVisualExportFilters;
}) {
  const [open, setOpen] = useState(false);
  const [rangeStart, setRangeStart] = useState(start);
  const [rangeEnd, setRangeEnd] = useState(end);
  const [activePreset, setActivePreset] = useState<string | null>('displayed');
  const [format, setFormat] = useState<VisualExportFormat>('pdf');
  const [layoutChoice, setLayoutChoice] = useState<VisualExportLayout | null>(null);
  const [includePending, setIncludePending] = useState(true);
  const [applySearch, setApplySearch] = useState(true);
  const [applyPendingOnly, setApplyPendingOnly] = useState(true);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  const screenSearch = normalizeVisualExportSearch(filters?.search);
  const screenPendingOnly = filters?.pendingOnly === true;
  const teamParam = resolveVisualExportTeam(teamId, filters);
  const presets = exportPresets(start, end);
  const datesComplete = isValidISODate(rangeStart) && isValidISODate(rangeEnd);
  const datesValid = datesComplete && validVisualExportPeriod(rangeStart, rangeEnd);
  const dateError = !datesComplete
    ? 'Indiquez deux dates complètes.'
    : rangeEnd < rangeStart
      ? 'La date de fin doit suivre la date de début.'
      : !datesValid
        ? 'La période est limitée à 366 jours : raccourcissez-la.'
        : null;
  const dayCount = datesValid ? diffDays(rangeStart, rangeEnd) + 1 : 0;
  const layout: VisualExportLayout = layoutChoice ?? recommendedLayout(rangeStart, rangeEnd);
  const periodLayoutAllowed = dayCount > 0 && dayCount <= MAX_PERIOD_LAYOUT_DAYS;
  const busy = phase !== 'idle';

  const plan = useMemo(
    () => (prepared ? planVisualExport(prepared.snapshot, { format, layout }) : null),
    [prepared, format, layout],
  );

  function cancelWork() {
    controller.current?.abort();
    controller.current = null;
    setPhase('idle');
    setProgress(null);
  }

  function invalidate() {
    cancelWork();
    setPrepared(null);
    setError(null);
    setNotice(null);
  }

  function openModal() {
    setRangeStart(start);
    setRangeEnd(end);
    setActivePreset('displayed');
    setFormat('pdf');
    setLayoutChoice(null);
    setIncludePending(true);
    setApplySearch(true);
    setApplyPendingOnly(true);
    invalidate();
    setOpen(true);
  }

  function close() {
    cancelWork();
    setOpen(false);
  }

  function applyPreset(id: string) {
    const preset = presets.find((p) => p.id === id);
    if (!preset) return;
    setRangeStart(preset.start);
    setRangeEnd(preset.end);
    setActivePreset(id);
    invalidate();
  }

  function cancel() {
    cancelWork();
    setNotice(phase === 'preparing' ? 'Préparation annulée.' : 'Génération annulée : aucun fichier n’a été produit.');
  }

  async function prepare() {
    if (!datesValid) {
      setError(dateError ?? 'Choisissez des dates valides.');
      return;
    }
    cancelWork();
    const ctrl = new AbortController();
    controller.current = ctrl;
    const request: VisualExportQueryInput = {
      start: rangeStart,
      end: rangeEnd,
      team: teamParam,
      includePending,
      search: applySearch ? screenSearch : '',
      pendingOnly: applyPendingOnly && screenPendingOnly,
    };
    setPhase('preparing');
    setError(null);
    setNotice(null);
    setPrepared(null);
    try {
      const query = buildVisualExportQuery(request);
      query.set('format', format);
      const response = await fetch(`/api/v1/exports/calendrier-visuel?${query.toString()}`, { credentials: 'same-origin', signal: ctrl.signal });
      if (!response.ok) throw new Error(await problemDetail(response, 'Aperçu impossible. Réessayez ou réduisez la période.'));
      const snapshot = (await response.json()) as VisualExportSnapshot;
      if (ctrl.signal.aborted) return;
      setPrepared({ snapshot, request });
    } catch (cause) {
      if (ctrl.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : 'Aperçu impossible. Réessayez.');
    } finally {
      if (controller.current === ctrl) {
        controller.current = null;
        setPhase('idle');
      }
    }
  }

  async function download() {
    if (!prepared || !plan || plan.issue || plan.pages.length === 0) return;
    cancelWork();
    const ctrl = new AbortController();
    controller.current = ctrl;
    const { snapshot, request } = prepared;
    setPhase('generating');
    setProgress({ done: 0, total: plan.pageCount });
    setError(null);
    setNotice(null);
    try {
      const context: RenderContext = { plan, snapshot, dayIndex: buildDayIndex(snapshot), inks: typeInks(snapshot) };
      const blob = plan.format === 'png'
        ? await renderPng(context, ctrl.signal)
        : await renderPdf(context, ctrl.signal, (done) => {
            if (!ctrl.signal.aborted) setProgress({ done, total: plan.pageCount });
          });
      throwIfAborted(ctrl.signal);
      const filename = visualExportFilename({
        scopeKind: snapshot.meta.scopeKind,
        scopeLabel: snapshot.meta.scopeLabel,
        start: snapshot.meta.dateRange.start,
        end: snapshot.meta.dateRange.end,
        format: plan.format,
        filtered: Boolean(request.search) || request.pendingOnly,
      });
      // Trace du téléchargement effectif, avant de remettre le fichier.
      const response = await fetch('/api/v1/exports/calendrier-visuel', {
        method: 'POST',
        credentials: 'same-origin',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          debut: request.start,
          fin: request.end,
          equipe: request.team ?? '',
          includePending: request.includePending,
          recherche: request.search,
          pendingOnly: request.pendingOnly,
          format: plan.format,
          layout: plan.layout,
          pageCount: plan.pageCount,
          memberCount: snapshot.meta.memberCount,
        }),
      });
      if (!response.ok) throw new Error(await problemDetail(response, 'Téléchargement refusé. Préparez de nouveau l’aperçu.'));
      throwIfAborted(ctrl.signal);
      triggerDownload(blob, filename);
      setNotice(`Fichier prêt : ${filename}`);
    } catch (cause) {
      if (ctrl.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : 'Génération du fichier impossible.');
    } finally {
      if (controller.current === ctrl) {
        controller.current = null;
        setPhase('idle');
        setProgress(null);
      }
    }
  }

  const snapshot = prepared?.snapshot ?? null;
  const activeFilters = [
    applySearch && screenSearch ? `nom contenant « ${screenSearch} »` : null,
    applyPendingOnly && screenPendingOnly ? 'personnes avec une demande en attente' : null,
  ].filter((value): value is string => value !== null);

  return (
    <>
      <button
        type="button"
        onClick={openModal}
        className="press inline-flex h-9 items-center justify-center gap-2 rounded-control border border-line bg-raised px-3.5 text-sm font-medium text-muted hover:text-fg"
      >
        <FileDown className="h-4 w-4" aria-hidden />
        <span className="sm:hidden">Export</span>
        <span className="hidden sm:inline">Exporter PDF / PNG</span>
      </button>
      <Modal open={open} onClose={close} label="Exporter le calendrier en PDF ou PNG">
        <div className="min-w-0 space-y-4">
          <div>
            <h2 className="text-lg font-semibold">Exporter le calendrier</h2>
            <p className="text-sm text-muted">{snapshot?.meta.scopeLabel ?? scopeLabel}</p>
          </div>

          <fieldset disabled={busy} className="min-w-0 space-y-4">
            <legend className="sr-only">Réglages de l’export</legend>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Périodes rapides">
              {presets.map((preset) => {
                const active = activePreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => applyPreset(preset.id)}
                    className={cn(
                      'rounded-control border px-2.5 py-1 text-xs font-medium disabled:opacity-50',
                      active ? 'border-primary bg-primary-soft text-fg' : 'border-line bg-raised text-muted hover:text-fg',
                    )}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="min-w-0 space-y-1 text-sm">
                <span className="font-medium">Du</span>
                <input
                  type="date"
                  value={rangeStart}
                  aria-invalid={dateError ? true : undefined}
                  aria-describedby={dateError ? 'visual-export-date-error' : undefined}
                  onChange={(e) => { setRangeStart(e.target.value); setActivePreset(null); invalidate(); }}
                  className="w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm"
                />
              </label>
              <label className="min-w-0 space-y-1 text-sm">
                <span className="font-medium">Au</span>
                <input
                  type="date"
                  value={rangeEnd}
                  min={rangeStart}
                  aria-invalid={dateError ? true : undefined}
                  aria-describedby={dateError ? 'visual-export-date-error' : undefined}
                  onChange={(e) => { setRangeEnd(e.target.value); setActivePreset(null); invalidate(); }}
                  className="w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm"
                />
              </label>
            </div>
            {dateError && <p id="visual-export-date-error" className="text-sm text-danger">{dateError}</p>}

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="min-w-0 space-y-1 text-sm">
                <span className="font-medium">Format</span>
                <select
                  value={format}
                  onChange={(e) => { setFormat(e.target.value === 'png' ? 'png' : 'pdf'); setError(null); setNotice(null); }}
                  className="w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm"
                >
                  <option value="pdf">PDF (paginé)</option>
                  <option value="png">PNG (image unique)</option>
                </select>
              </label>
              {format === 'pdf' && (
                <label className="min-w-0 space-y-1 text-sm">
                  <span className="font-medium">Mise en page</span>
                  <select
                    value={layout}
                    onChange={(e) => {
                      const next = VISUAL_EXPORT_LAYOUTS.find((option) => option.id === e.target.value);
                      if (next) setLayoutChoice(next.id);
                      setError(null);
                      setNotice(null);
                    }}
                    className="w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm"
                  >
                    {VISUAL_EXPORT_LAYOUTS.map((option) => (
                      <option key={option.id} value={option.id} disabled={option.id === 'period' && !periodLayoutAllowed && layout !== 'period'}>
                        {option.id === 'period' && !periodLayoutAllowed ? `${option.label} — six mois maximum` : option.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            <div className="space-y-2 text-sm">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={includePending}
                  onChange={(e) => { setIncludePending(e.target.checked); invalidate(); }}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-line"
                />
                <span>Inclure les demandes en attente de pré-validation (NV)</span>
              </label>
              {screenSearch && (
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={applySearch}
                    onChange={(e) => { setApplySearch(e.target.checked); invalidate(); }}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-line"
                  />
                  <span className="min-w-0 break-words">Seulement les personnes dont le nom contient « {screenSearch} » (filtre de l’écran)</span>
                </label>
              )}
              {screenPendingOnly && (
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={applyPendingOnly}
                    onChange={(e) => { setApplyPendingOnly(e.target.checked); invalidate(); }}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-line"
                  />
                  <span>Seulement les personnes ayant une demande en attente (filtre de l’écran)</span>
                </label>
              )}
              <p className="text-xs text-muted">
                Le document montre au plus ce que vous voyez à l’écran : les types d’absence confidentiels apparaissent sous « ABS » et aucun motif n’est exporté.
              </p>
            </div>
          </fieldset>

          {error && <Alert level="danger">{error}</Alert>}
          {notice && <p role="status" className="text-sm text-muted">{notice}</p>}

          <div role="status" aria-live="polite" className="min-w-0">
            {phase === 'preparing' && <p className="text-sm text-muted">Préparation de l’aperçu…</p>}
            {phase === 'generating' && progress && (
              <div className="space-y-1.5">
                <p className="text-sm text-muted">
                  {plan?.format === 'png' ? 'Génération de l’image…' : `Génération de la page ${Math.min(progress.done + 1, progress.total)} sur ${progress.total}…`}
                </p>
                <progress
                  max={Math.max(1, progress.total)}
                  value={progress.done}
                  aria-label="Progression de la génération"
                  className="h-2 w-full overflow-hidden rounded-control accent-primary"
                />
              </div>
            )}
            {snapshot && plan && phase === 'idle' && (
              <div className="space-y-1 rounded-control border border-line bg-sunken p-3 text-sm">
                <p className="font-medium">Aperçu du périmètre</p>
                <p className="text-muted">
                  {snapshot.meta.scopeLabel} · {plural(snapshot.meta.memberCount, 'personne')} · {formatRangeFr(snapshot.meta.dateRange.start, snapshot.meta.dateRange.end)}
                </p>
                <p className="text-muted">
                  {plan.format === 'png'
                    ? plan.png && plan.png.scale
                      ? `Image PNG de ${Math.round(plan.png.width * plan.png.scale).toLocaleString('fr-FR')} × ${Math.round(plan.png.height * plan.png.scale).toLocaleString('fr-FR')} pixels`
                      : 'Image PNG'
                    : `PDF de ${plural(plan.pageCount, 'page')}, ${plan.geometry.paper === 'A3' ? 'A3' : 'A4'} paysage`}
                  {' · '}
                  {snapshot.meta.stateLabel}
                </p>
                {activeFilters.length > 0 && <p className="text-muted">Filtres appliqués : {activeFilters.join(' ; ')}.</p>}
                {snapshot.meta.provisional && (
                  <p className="font-medium text-warning">Document provisoire : des demandes en attente de pré-validation sont incluses.</p>
                )}
              </div>
            )}
          </div>

          {plan?.issue && phase === 'idle' && (
            <Alert level="warning">
              <span className="block">{plan.issue.message}</span>
              {plan.issue.code === 'png_too_large' && (
                <button type="button" onClick={() => setFormat('pdf')} className="mt-2 font-semibold underline underline-offset-2">
                  Passer au PDF
                </button>
              )}
              {plan.issue.code === 'too_many_pages' && layout === 'detailed' && (
                <button type="button" onClick={() => setLayoutChoice('month')} className="mt-2 font-semibold underline underline-offset-2">
                  Un mois par page
                </button>
              )}
            </Alert>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={prepare}
              loading={phase === 'preparing'}
              disabled={busy || !datesValid}
              aria-describedby={dateError ? 'visual-export-date-error' : undefined}
            >
              <Eye className="h-4 w-4" aria-hidden />
              Préparer l’aperçu
            </Button>
            <Button type="button" onClick={download} loading={phase === 'generating'} disabled={busy || !plan || !!plan.issue}>
              <Download className="h-4 w-4" aria-hidden />
              Télécharger
            </Button>
            {busy && (
              <Button type="button" variant="secondary" onClick={cancel}>
                Annuler
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={close}>
              Fermer
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
