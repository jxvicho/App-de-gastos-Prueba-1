import { createCanvas, SKRSContext2D } from "@napi-rs/canvas";
import { fmtNum } from "../utils/money";
import type { MonthlyReportData } from "./monthlyReportData";

type TextAlign = "left" | "right" | "center";

// Mismo sistema visual que weeklyReportImage.ts (fuentes instaladas en el Dockerfile).
const FONT = '"DejaVu Sans"';
const EMOJI_FONT = '"Noto Color Emoji"';

const WIDTH = 1080;
const PADDING = 56;
const CONTENT_W = WIDTH - PADDING * 2;

const COLOR_BG = "#FAF9F6";
const COLOR_CARD_BG = "#F1EFEA";
const COLOR_TEXT = "#2B2B28";
const COLOR_TEXT_SOFT = "#8A8A82";
const COLOR_GOOD = "#3FA96B";
const COLOR_WARN = "#E0A03C";
const COLOR_ACCENT = "#4C6FE0";
const COLOR_TRACK = "#E4E2DC";
const COLOR_BUDGET = "#D9534F";

function roundedRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function money(amount: number, currency: string): string {
  return `${currency === "USD" ? "$" : "S/"} ${fmtNum(amount)}`;
}

function drawText(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  opts: { size: number; weight?: "normal" | "bold"; color?: string; align?: TextAlign; font?: string }
) {
  ctx.font = `${opts.weight === "bold" ? "bold " : ""}${opts.size}px ${opts.font ?? FONT}`;
  ctx.fillStyle = opts.color ?? COLOR_TEXT;
  ctx.textAlign = opts.align ?? "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, x, y);
}

function wrapLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function shorten(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

/** Tarjeta KPI con monto y variación vs. el mes anterior. */
function drawKpiCard(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  label: string,
  value: string,
  valueColor: string,
  sub: { text: string; color: string } | null
) {
  const h = 150;
  roundedRect(ctx, x, y, w, h, 24);
  ctx.fillStyle = COLOR_CARD_BG;
  ctx.fill();
  drawText(ctx, label, x + 24, y + 40, { size: 22, weight: "bold", color: COLOR_TEXT_SOFT });
  drawText(ctx, value, x + 24, y + 88, { size: 32, weight: "bold", color: valueColor });
  if (sub) drawText(ctx, sub.text, x + 24, y + 126, { size: 18, weight: "bold", color: sub.color });
}

function changeSub(pct: number | null, prevMonth: string, goodWhenNegative: boolean): { text: string; color: string } | null {
  if (pct === null) return null;
  const up = pct > 0;
  const good = up ? !goodWhenNegative : goodWhenNegative;
  const color = pct === 0 ? COLOR_TEXT_SOFT : good ? COLOR_GOOD : COLOR_WARN;
  const arrow = pct === 0 ? "→" : up ? "↑" : "↓";
  return { text: `${arrow} ${Math.abs(pct)}% vs. ${prevMonth}`, color };
}

/** Línea acumulada: este mes (azul, sólido) vs. mes anterior (gris) + presupuesto (rojo punteado). */
function drawPaceChart(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  drawText(ctx, "Ritmo del mes", x, y, { size: 28, weight: "bold" });
  const top = y + 36;
  // Leyenda
  const legendY = top + 16;
  let lx = x;
  const legend: Array<{ label: string; color: string; dashed?: boolean }> = [
    { label: data.monthLabel.split(" ")[0], color: COLOR_ACCENT },
    ...(data.hasPrevMonth ? [{ label: data.prevMonthLabel, color: "#B8B6AE" }] : []),
    ...(data.budget !== null ? [{ label: "Presupuesto", color: COLOR_BUDGET, dashed: true }] : []),
  ];
  for (const item of legend) {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 4;
    ctx.setLineDash(item.dashed ? [8, 6] : []);
    ctx.beginPath();
    ctx.moveTo(lx, legendY - 6);
    ctx.lineTo(lx + 34, legendY - 6);
    ctx.stroke();
    ctx.setLineDash([]);
    drawText(ctx, item.label, lx + 44, legendY, { size: 18, color: COLOR_TEXT_SOFT });
    ctx.font = `18px ${FONT}`;
    lx += 44 + ctx.measureText(item.label).width + 28;
  }

  const chartTop = top + 50;
  const chartH = 260;
  const left = x + 8;
  const right = x + w - 8;
  const plotW = right - left;
  const bottom = chartTop + chartH;

  const maxVal = Math.max(
    data.cumulative[data.cumulative.length - 1] ?? 0,
    data.prevCumulative[data.prevCumulative.length - 1] ?? 0,
    data.budget ?? 0,
    1
  );
  const yMax = maxVal * 1.12;
  const px = (day: number) => left + ((day - 1) / Math.max(data.daysInMonth - 1, 1)) * plotW;
  const py = (v: number) => bottom - (v / yMax) * chartH;

  // Líneas guía
  ctx.strokeStyle = COLOR_TRACK;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const gy = bottom - (chartH * i) / 3;
    ctx.beginPath();
    ctx.moveTo(left, gy);
    ctx.lineTo(right, gy);
    ctx.stroke();
  }

  // Presupuesto
  if (data.budget !== null) {
    ctx.strokeStyle = COLOR_BUDGET;
    ctx.lineWidth = 3;
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.moveTo(left, py(data.budget));
    ctx.lineTo(right, py(data.budget));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const drawLine = (series: number[], color: string, width: number) => {
    if (series.length === 0) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    series.forEach((v, i) => {
      const dx = px(Math.min(i + 1, data.daysInMonth));
      if (i === 0) ctx.moveTo(dx, py(v));
      else ctx.lineTo(dx, py(v));
    });
    ctx.stroke();
  };

  if (data.hasPrevMonth) drawLine(data.prevCumulative.slice(0, data.daysInMonth), "#B8B6AE", 4);

  // Área bajo la línea del mes
  if (data.cumulative.length > 0) {
    ctx.beginPath();
    ctx.moveTo(px(1), bottom);
    data.cumulative.forEach((v, i) => ctx.lineTo(px(i + 1), py(v)));
    ctx.lineTo(px(data.daysInMonth), bottom);
    ctx.closePath();
    ctx.fillStyle = "rgba(76,111,224,0.12)";
    ctx.fill();
  }
  drawLine(data.cumulative, COLOR_ACCENT, 6);

  // Punto final + total
  const endV = data.cumulative[data.cumulative.length - 1] ?? 0;
  ctx.beginPath();
  ctx.arc(px(data.daysInMonth), py(endV), 9, 0, Math.PI * 2);
  ctx.fillStyle = COLOR_ACCENT;
  ctx.fill();
  drawText(ctx, money(endV, data.currency), right, py(endV) - 18, { size: 20, weight: "bold", color: COLOR_ACCENT, align: "right" });

  // Eje X: días 1, 8, 15, 22, último
  const ticks = [1, 8, 15, 22, data.daysInMonth];
  for (const d of ticks) {
    drawText(ctx, String(d), px(d), bottom + 30, { size: 18, color: COLOR_TEXT_SOFT, align: d === 1 ? "left" : d === data.daysInMonth ? "right" : "center" });
  }

  return bottom + 56;
}

/** Donut por categoría + lista con monto y % del total. */
function drawCategories(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  drawText(ctx, "Gastos por categoría", x, y, { size: 28, weight: "bold" });
  const top = y + 40;
  const cx = x + 140;
  const cy = top + 140;
  const outerR = 125;
  const innerR = 74;
  const total = data.categories.reduce((a, c) => a + c.amount, 0);

  if (total <= 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = COLOR_CARD_BG;
    ctx.fill();
  } else if (data.categories.length === 1) {
    // Skia no dibuja el barrido completo de 2π con moveTo+arc: círculo directo.
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = data.categories[0].colorHex;
    ctx.fill();
  } else {
    let a = -Math.PI / 2;
    for (const c of data.categories) {
      const slice = (c.amount / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, outerR, a, a + slice);
      ctx.closePath();
      ctx.fillStyle = c.colorHex;
      ctx.fill();
      a += slice;
    }
  }
  ctx.beginPath();
  ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
  ctx.fillStyle = COLOR_BG;
  ctx.fill();
  drawText(ctx, money(total, data.currency), cx, cy - 2, { size: 22, weight: "bold", align: "center" });
  drawText(ctx, "total", cx, cy + 22, { size: 16, color: COLOR_TEXT_SOFT, align: "center" });

  const listX = x + 330;
  let rowY = top + 28;
  const rowH = 48;
  for (const c of data.categories) {
    ctx.beginPath();
    ctx.arc(listX + 10, rowY - 8, 9, 0, Math.PI * 2);
    ctx.fillStyle = c.colorHex;
    ctx.fill();
    drawText(ctx, c.icon, listX + 30, rowY, { size: 22, font: EMOJI_FONT });
    ctx.font = `21px ${FONT}`;
    drawText(ctx, shorten(ctx, c.name, 220), listX + 68, rowY, { size: 21 });
    drawText(ctx, `${c.pct}%`, x + w - 190, rowY, { size: 20, color: COLOR_TEXT_SOFT, align: "right" });
    drawText(ctx, money(c.amount, data.currency), x + w, rowY, { size: 21, weight: "bold", align: "right" });
    rowY += rowH;
  }
  return top + Math.max(300, data.categories.length * rowH + 50);
}

/** Top comercios con barras proporcionales. */
function drawMerchants(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  drawText(ctx, "Dónde más gastaste", x, y, { size: 28, weight: "bold" });
  let rowY = y + 52;
  const max = Math.max(...data.topMerchants.map((m) => m.amount), 1);
  for (const m of data.topMerchants) {
    ctx.font = `21px ${FONT}`;
    drawText(ctx, shorten(ctx, m.name, w - 260), x, rowY, { size: 21 });
    drawText(ctx, money(m.amount, data.currency), x + w, rowY, { size: 21, weight: "bold", align: "right" });
    roundedRect(ctx, x, rowY + 12, w, 14, 7);
    ctx.fillStyle = COLOR_TRACK;
    ctx.fill();
    roundedRect(ctx, x, rowY + 12, Math.max(14, (m.amount / max) * w), 14, 7);
    ctx.fillStyle = COLOR_ACCENT;
    ctx.fill();
    rowY += 70;
  }
  return rowY + 4;
}

function insightText(data: MonthlyReportData): string {
  const parts: string[] = [];
  const top = data.categories.find((c) => c.name !== "Otras");
  if (top) parts.push(`${top.name} fue tu categoría con más gasto: ${top.pct}% del total.`);
  if (data.peakDay) parts.push(`Tu día más pesado fue el ${data.peakDay.day}, con ${money(data.peakDay.amount, data.currency)}.`);
  parts.push(`Gastaste en promedio ${money(data.dailyAvg, data.currency)} al día.`);
  if (data.budget !== null && data.budget > 0) {
    const diff = Math.abs(data.budget - data.totalExpense);
    parts.push(data.totalExpense > data.budget ? `Te pasaste del presupuesto por ${money(diff, data.currency)}.` : `Cerraste ${money(diff, data.currency)} por debajo de tu presupuesto.`);
  }
  return parts.join(" ");
}

function drawFooter(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  const iconColW = 84;
  ctx.font = `20px ${FONT}`;
  const lines = wrapLines(ctx, insightText(data), w - iconColW - 32);
  const lineHeight = 30;
  const blockH = lines.length * lineHeight;
  const boxH = Math.max(120, blockH + 64);
  roundedRect(ctx, x, y, w, boxH, 20);
  ctx.fillStyle = COLOR_CARD_BG;
  ctx.fill();
  drawText(ctx, data.categories[0]?.icon ?? "📊", x + iconColW / 2, y + boxH / 2 + 14, { size: 36, font: EMOJI_FONT, align: "center" });
  let lineY = y + (boxH - blockH) / 2 + 22;
  ctx.font = `20px ${FONT}`;
  ctx.fillStyle = COLOR_TEXT;
  ctx.textAlign = "left";
  for (const line of lines) {
    ctx.fillText(line, x + iconColW, lineY);
    lineY += lineHeight;
  }
  return y + boxH;
}

/** Dibuja el reporte mensual completo y devuelve el PNG (alto dinámico). */
export function buildMonthlyReportImage(data: MonthlyReportData): Buffer {
  // Alto máximo holgado; se recorta al final según donde terminó el contenido.
  const canvas = createCanvas(WIDTH, 2400);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = COLOR_BG;
  ctx.fillRect(0, 0, WIDTH, 2400);

  let y = PADDING + 36;
  drawText(ctx, `Hola ${data.userName}, así cerró ${data.monthLabel.split(" ")[0]}`, PADDING, y, { size: 34, weight: "bold" });
  y += 34;
  drawText(ctx, data.rangeLabel, PADDING, y, { size: 22, color: COLOR_TEXT_SOFT });
  y += 36;

  const gap = 20;
  const cardW = (CONTENT_W - gap * 2) / 3;
  const netPositive = data.net >= 0;
  drawKpiCard(ctx, PADDING, y, cardW, "Gastaste", money(data.totalExpense, data.currency), COLOR_TEXT, changeSub(data.expenseChangePct, data.prevMonthLabel, true));
  drawKpiCard(ctx, PADDING + cardW + gap, y, cardW, "Ingresaste", money(data.totalIncome, data.currency), COLOR_TEXT, changeSub(data.incomeChangePct, data.prevMonthLabel, false));
  drawKpiCard(
    ctx,
    PADDING + (cardW + gap) * 2,
    y,
    cardW,
    "Balance",
    `${netPositive ? "+" : "−"}${money(Math.abs(data.net), data.currency)}`,
    netPositive ? COLOR_GOOD : COLOR_WARN,
    { text: netPositive ? "Te sobró plata" : "Gastaste más de lo que entró", color: COLOR_TEXT_SOFT }
  );
  y += 150 + 52;

  y = drawPaceChart(ctx, PADDING, y, CONTENT_W, data) + 24;
  if (data.categories.length > 0) y = drawCategories(ctx, PADDING, y, CONTENT_W, data) + 16;
  if (data.topMerchants.length > 0) y = drawMerchants(ctx, PADDING, y, CONTENT_W, data) + 20;
  y = drawFooter(ctx, PADDING, y, CONTENT_W, data);
  y += PADDING;

  // Recorta el lienzo al alto real usado.
  const out = createCanvas(WIDTH, Math.ceil(y));
  out.getContext("2d").drawImage(canvas, 0, 0);
  return out.toBuffer("image/png");
}
