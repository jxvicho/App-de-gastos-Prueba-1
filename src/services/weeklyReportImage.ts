import { createCanvas, SKRSContext2D } from "@napi-rs/canvas";
import type { WeeklyReportData } from "./weeklyReportData";
import {
  C, CONTENT_W, EMOJI_FONT, PADDING, WIDTH, card, drawFooterBrand, drawHeader, drawInsightBox, drawPill, drawText, fam, money, roundedRect,
} from "./reportStyle";

// Reporte semanal con el estilo del dashboard (paleta, Figtree y logo en reportStyle.ts).

function drawSummaryCard(
  ctx: SKRSContext2D, x: number, y: number, w: number, h: number,
  label: string, amount: number, changePct: number | null, goodWhenNegative: boolean,
  noDataLabel: string, currency: string, amountColor: string
) {
  card(ctx, x, y, w, h);
  drawText(ctx, label, x + 30, y + 46, { size: 22, weight: 700, color: C.inkSoft });
  drawText(ctx, money(amount, currency), x + 30, y + 100, { size: 44, weight: 800, color: amountColor });
  if (amount === 0) {
    drawText(ctx, noDataLabel, x + 30, y + 140, { size: 20, weight: 600, color: C.inkFaint });
    return;
  }
  if (changePct === null) return;
  const inc = changePct > 0;
  const good = inc ? !goodWhenNegative : goodWhenNegative;
  const arrow = changePct === 0 ? "→" : inc ? "↑" : "↓";
  drawPill(ctx, x + 30, y + 118, `${arrow} ${Math.abs(changePct)}% vs. sem. pasada`, changePct === 0 ? "neutral" : good ? "good" : "warn");
}

/** Donut de gastos por categoría + lista top 4 (+"Otras") con ícono real y monto. */
function drawCategoryCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: WeeklyReportData): number {
  const h = 400;
  card(ctx, x, y, w, h);
  drawText(ctx, "Gastos por categoría", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });
  const cx = x + 32 + 150;
  const cy = y + 232;
  const outerR = 130;
  const innerR = 82;
  const total = data.categoryBreakdown.reduce((a, c) => a + c.amount, 0);
  if (total <= 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = C.blue100;
    ctx.fill();
    drawText(ctx, "Sin gastos", cx, cy + 8, { size: 20, weight: 600, color: C.inkFaint, align: "center" });
  } else {
    if (data.categoryBreakdown.length === 1) {
      // Skia no dibuja el barrido completo de 2π con moveTo+arc: círculo directo.
      ctx.beginPath();
      ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
      ctx.fillStyle = data.categoryBreakdown[0].colorHex;
      ctx.fill();
    } else {
      let a = -Math.PI / 2;
      for (const c of data.categoryBreakdown) {
        const s = (c.amount / total) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, outerR, a, a + s);
        ctx.closePath();
        ctx.fillStyle = c.colorHex;
        ctx.fill();
        a += s;
      }
      // Separadores blancos finos entre porciones
      a = -Math.PI / 2;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 4;
      for (const c of data.categoryBreakdown) {
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(a) * outerR, cy + Math.sin(a) * outerR);
        ctx.stroke();
        a += (c.amount / total) * Math.PI * 2;
      }
    }
    ctx.beginPath();
    ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    drawText(ctx, money(total, data.currency), cx, cy - 2, { size: 25, weight: 800, color: C.navy, align: "center" });
    drawText(ctx, "total", cx, cy + 26, { size: 17, weight: 600, color: C.inkFaint, align: "center" });
  }
  const listX = x + 340;
  let rowY = y + 120;
  data.categoryBreakdown.forEach((c) => {
    ctx.beginPath();
    ctx.arc(listX + 10, rowY - 8, 9, 0, Math.PI * 2);
    ctx.fillStyle = c.colorHex;
    ctx.fill();
    drawText(ctx, c.icon, listX + 32, rowY, { size: 24, font: EMOJI_FONT });
    drawText(ctx, c.name, listX + 72, rowY, { size: 23, weight: 600, color: C.ink });
    drawText(ctx, money(c.amount, data.currency), x + w - 32, rowY, { size: 23, weight: 800, color: C.navy, align: "right" });
    rowY += 56;
  });
  return y + h;
}

/** Barras Lunes-Domingo; el día pico se resalta y es el único con el monto exacto arriba. */
function drawDayCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: WeeklyReportData): number {
  const h = 370;
  card(ctx, x, y, w, h);
  drawText(ctx, "Gasto por día", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });
  const innerX = x + 36;
  const innerW = w - 72;
  const top = y + 100;
  const chartH = 190;
  const max = Math.max(...data.dayTotals.map((d) => d.amount), 1);
  const gap = 22;
  const barW = (innerW - gap * 6) / 7;
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(innerX, top + chartH + 6);
  ctx.lineTo(innerX + innerW, top + chartH + 6);
  ctx.stroke();
  data.dayTotals.forEach((d, i) => {
    const bx = innerX + i * (barW + gap);
    const peak = i === data.peakDayIndex;
    const bh = Math.max(8, (d.amount / max) * chartH);
    const by = top + chartH - bh;
    if (peak) drawText(ctx, money(d.amount, data.currency), bx + barW / 2, by - 14, { size: 19, weight: 800, color: C.blue600, align: "center" });
    roundedRect(ctx, bx, by, barW, bh, 10);
    if (peak) {
      const g = ctx.createLinearGradient(0, by, 0, by + bh);
      g.addColorStop(0, C.blue500);
      g.addColorStop(1, C.blue700);
      ctx.fillStyle = g;
    } else ctx.fillStyle = C.blue200;
    ctx.fill();
    drawText(ctx, d.label.slice(0, 3), bx + barW / 2, top + chartH + 40, {
      size: 19, weight: peak ? 800 : 600, color: peak ? C.blue600 : C.inkFaint, align: "center",
    });
  });
  return y + h;
}

/** Medidor tipo velocímetro (semicírculo) del % de presupuesto semanal usado. */
function drawBudgetCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: WeeklyReportData): number {
  const h = 380;
  card(ctx, x, y, w, h);
  drawText(ctx, "Presupuesto semanal", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });
  const budget = data.weeklyBudget!;
  const pct = budget > 0 ? data.totalExpense / budget : 0;
  const over = data.totalExpense > budget;
  const color = over ? C.amber : C.green600;
  const cx = x + w / 2;
  const cy = y + 238;
  const r = 150;
  const lw = 30;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(cx, cy, r, Math.PI, Math.PI * 2);
  ctx.strokeStyle = C.blue100;
  ctx.lineWidth = lw;
  ctx.stroke();
  // Arco de progreso, capado visualmente en 100% (si se pasó, el texto ya lo aclara).
  ctx.beginPath();
  ctx.arc(cx, cy, r, Math.PI, Math.PI + Math.PI * Math.min(pct, 1));
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.stroke();
  drawText(ctx, `${Math.round(pct * 100)}%`, cx, cy - 8, { size: 56, weight: 800, color, align: "center" });
  drawText(ctx, "usado", cx, cy + 24, { size: 19, weight: 600, color: C.inkFaint, align: "center" });
  const diff = Math.abs(budget - data.totalExpense);
  drawText(ctx, over ? `Te pasaste por ${money(diff, data.currency)}` : `Te quedan ${money(diff, data.currency)}`, cx, cy + 74, { size: 24, weight: 800, color, align: "center" });
  return y + h;
}

function insightText(data: WeeklyReportData): string {
  const parts: string[] = [];
  if (data.topCategory) parts.push(`${data.topCategory.name} fue tu categoría con más gasto esta semana — ${data.topCategory.pct}% del total.`);
  if (data.peakDay) parts.push(`El ${data.peakDay.label.toLowerCase()} concentró tu mayor gasto diario, con ${money(data.peakDay.amount, data.currency)}.`);
  if (parts.length === 0) parts.push("No tuviste gastos confirmados esta semana.");
  return parts.join(" ");
}

/**
 * Dibuja el reporte semanal completo y devuelve el PNG como Buffer, listo para subir a WhatsApp.
 * Alto dinámico: la sección de presupuesto se omite si el usuario no tiene uno configurado ese mes.
 */
export function buildWeeklyReportImage(data: WeeklyReportData): Buffer {
  const hasBudget = data.weeklyBudget !== null;
  const maxH = hasBudget ? 1900 : 1500;
  const canvas = createCanvas(WIDTH, maxH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, WIDTH, maxH);

  let y = drawHeader(ctx, { tag: "Resumen semanal", title: `Hola ${data.userName}, así te fue esta semana`, subtitle: data.weekLabel }) + 30;
  const gap = 24;
  const cw = (CONTENT_W - gap) / 2;
  const ch = 176;
  drawSummaryCard(ctx, PADDING, y, cw, ch, "Gastaste", data.totalExpense, data.expenseChangePct, true, "sin gastos", data.currency, C.navy);
  drawSummaryCard(ctx, PADDING + cw + gap, y, cw, ch, "Ingresaste", data.totalIncome, data.totalIncome === 0 ? null : data.incomeChangePct, false, "sin ingresos", data.currency, C.green600);
  y += ch + 28;
  y = drawCategoryCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  y = drawDayCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  if (hasBudget) y = drawBudgetCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  y = drawInsightBox(ctx, PADDING, y, CONTENT_W, insightText(data), data.topCategory?.icon ?? "📊") + 36;
  drawFooterBrand(ctx, y);

  const finalH = Math.min(maxH, Math.ceil(y + 30));
  const out = createCanvas(WIDTH, finalH);
  out.getContext("2d").drawImage(canvas, 0, 0);
  return out.toBuffer("image/png");
}
