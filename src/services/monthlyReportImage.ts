import { createCanvas, SKRSContext2D } from "@napi-rs/canvas";
import type { MonthlyReportData } from "./monthlyReportData";
import {
  C, CONTENT_W, EMOJI_FONT, PADDING, WIDTH, card, drawFooterBrand, drawHeader, drawInsightBox, drawPill, drawText, fam, money, roundedRect, shorten,
} from "./reportStyle";

// Reporte mensual con el estilo del dashboard (paleta, Figtree y logo en reportStyle.ts).

/** Tarjeta KPI con monto y variación vs. el mes anterior. */
function drawKpiCard(
  ctx: SKRSContext2D, x: number, y: number, w: number,
  label: string, value: string, valueColor: string,
  sub: { text: string; kind: "good" | "warn" | "neutral" } | null
) {
  const h = 170;
  card(ctx, x, y, w, h);
  drawText(ctx, label, x + 26, y + 44, { size: 21, weight: 700, color: C.inkSoft });
  drawText(ctx, value, x + 26, y + 92, { size: 33, weight: 800, color: valueColor });
  if (sub) drawPill(ctx, x + 26, y + 112, sub.text, sub.kind, 17);
}

function changeSub(pct: number | null, prevMonth: string, goodWhenNegative: boolean): { text: string; kind: "good" | "warn" | "neutral" } | null {
  if (pct === null) return null;
  const up = pct > 0;
  const good = up ? !goodWhenNegative : goodWhenNegative;
  const arrow = pct === 0 ? "→" : up ? "↑" : "↓";
  return { text: `${arrow} ${Math.abs(pct)}% vs. ${prevMonth}`, kind: pct === 0 ? "neutral" : good ? "good" : "warn" };
}

/** Línea acumulada: este mes (azul, sólido) vs. mes anterior (gris) + presupuesto (rojo punteado). */
function drawPaceCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  const h = 450;
  card(ctx, x, y, w, h);
  drawText(ctx, "Ritmo del mes", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });

  // Leyenda
  const legendY = y + 96;
  let lx = x + 32;
  const legend: Array<{ label: string; color: string; dashed?: boolean }> = [
    { label: data.monthLabel.split(" ")[0], color: C.blue600 },
    ...(data.hasPrevMonth ? [{ label: data.prevMonthLabel, color: C.gray }] : []),
    ...(data.budget !== null ? [{ label: "Presupuesto", color: C.red, dashed: true }] : []),
  ];
  for (const item of legend) {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.setLineDash(item.dashed ? [8, 6] : []);
    ctx.beginPath();
    ctx.moveTo(lx, legendY - 6);
    ctx.lineTo(lx + 34, legendY - 6);
    ctx.stroke();
    ctx.setLineDash([]);
    drawText(ctx, item.label, lx + 44, legendY, { size: 19, weight: 600, color: C.inkSoft });
    ctx.font = `19px ${fam(600)}`;
    lx += 44 + ctx.measureText(item.label).width + 30;
  }

  const chartTop = y + 130;
  const chartH = 220;
  const left = x + 40;
  const right = x + w - 40;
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

  ctx.strokeStyle = C.line;
  ctx.lineWidth = 1.5;
  for (let i = 0; i <= 3; i++) {
    const gy = bottom - (chartH * i) / 3;
    ctx.beginPath();
    ctx.moveTo(left, gy);
    ctx.lineTo(right, gy);
    ctx.stroke();
  }

  if (data.budget !== null) {
    ctx.strokeStyle = C.red;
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

  if (data.hasPrevMonth) drawLine(data.prevCumulative.slice(0, data.daysInMonth), C.gray, 4);

  // Área bajo la línea del mes (degradado suave)
  if (data.cumulative.length > 0) {
    ctx.beginPath();
    ctx.moveTo(px(1), bottom);
    data.cumulative.forEach((v, i) => ctx.lineTo(px(i + 1), py(v)));
    ctx.lineTo(px(data.cumulative.length), bottom);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, chartTop, 0, bottom);
    g.addColorStop(0, "rgba(36,114,200,0.28)");
    g.addColorStop(1, "rgba(36,114,200,0.02)");
    ctx.fillStyle = g;
    ctx.fill();
  }
  drawLine(data.cumulative, C.blue600, 6);

  // Punto final + total
  const endV = data.cumulative[data.cumulative.length - 1] ?? 0;
  const endX = px(Math.min(data.cumulative.length || 1, data.daysInMonth));
  ctx.beginPath();
  ctx.arc(endX, py(endV), 10, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = C.blue600;
  ctx.stroke();
  drawText(ctx, money(endV, data.currency), right, py(endV) - 20, { size: 21, weight: 800, color: C.blue600, align: "right" });

  // Eje X: días 1, 8, 15, 22, último
  for (const d of [1, 8, 15, 22, data.daysInMonth]) {
    drawText(ctx, String(d), px(d), bottom + 34, { size: 18, weight: 600, color: C.inkFaint, align: d === 1 ? "left" : d === data.daysInMonth ? "right" : "center" });
  }
  return y + h;
}

/** Donut por categoría + lista con monto y % del total. */
function drawCategoryCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  const rowH = 52;
  const h = Math.max(380, 130 + data.categories.length * rowH + 30);
  card(ctx, x, y, w, h);
  drawText(ctx, "Gastos por categoría", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });
  const cx = x + 32 + 140;
  const cy = y + 110 + 140;
  const outerR = 125;
  const innerR = 78;
  const total = data.categories.reduce((a, c) => a + c.amount, 0);

  if (total <= 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = C.blue100;
    ctx.fill();
  } else if (data.categories.length === 1) {
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = data.categories[0].colorHex;
    ctx.fill();
  } else {
    let a = -Math.PI / 2;
    for (const c of data.categories) {
      const s = (c.amount / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, outerR, a, a + s);
      ctx.closePath();
      ctx.fillStyle = c.colorHex;
      ctx.fill();
      a += s;
    }
    a = -Math.PI / 2;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 4;
    for (const c of data.categories) {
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
  drawText(ctx, money(total, data.currency), cx, cy - 2, { size: 23, weight: 800, color: C.navy, align: "center" });
  drawText(ctx, "total", cx, cy + 24, { size: 17, weight: 600, color: C.inkFaint, align: "center" });

  const listX = x + 330;
  let rowY = y + 130;
  for (const c of data.categories) {
    ctx.beginPath();
    ctx.arc(listX + 10, rowY - 8, 9, 0, Math.PI * 2);
    ctx.fillStyle = c.colorHex;
    ctx.fill();
    drawText(ctx, c.icon, listX + 30, rowY, { size: 22, font: EMOJI_FONT });
    ctx.font = `22px ${fam(600)}`;
    drawText(ctx, shorten(ctx, c.name, 200), listX + 68, rowY, { size: 22, weight: 600, color: C.ink });
    drawText(ctx, `${c.pct}%`, x + w - 190, rowY, { size: 20, weight: 600, color: C.inkFaint, align: "right" });
    drawText(ctx, money(c.amount, data.currency), x + w - 32, rowY, { size: 22, weight: 800, color: C.navy, align: "right" });
    rowY += rowH;
  }
  return y + h;
}

/** Top comercios con barras proporcionales. */
function drawMerchantCard(ctx: SKRSContext2D, x: number, y: number, w: number, data: MonthlyReportData): number {
  const rowH = 76;
  const h = 100 + data.topMerchants.length * rowH + 10;
  card(ctx, x, y, w, h);
  drawText(ctx, "Dónde más gastaste", x + 32, y + 52, { size: 28, weight: 800, color: C.navy });
  const ix = x + 32;
  const iw = w - 64;
  let rowY = y + 112;
  const max = Math.max(...data.topMerchants.map((m) => m.amount), 1);
  for (const m of data.topMerchants) {
    ctx.font = `22px ${fam(600)}`;
    drawText(ctx, shorten(ctx, m.name, iw - 260), ix, rowY, { size: 22, weight: 600, color: C.ink });
    drawText(ctx, money(m.amount, data.currency), ix + iw, rowY, { size: 22, weight: 800, color: C.navy, align: "right" });
    roundedRect(ctx, ix, rowY + 14, iw, 14, 7);
    ctx.fillStyle = C.blue100;
    ctx.fill();
    roundedRect(ctx, ix, rowY + 14, Math.max(14, (m.amount / max) * iw), 14, 7);
    const g = ctx.createLinearGradient(ix, 0, ix + iw, 0);
    g.addColorStop(0, C.blue500);
    g.addColorStop(1, C.blue700);
    ctx.fillStyle = g;
    ctx.fill();
    rowY += rowH;
  }
  return y + h;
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

/** Dibuja el reporte mensual completo y devuelve el PNG (alto dinámico). */
export function buildMonthlyReportImage(data: MonthlyReportData): Buffer {
  // Alto máximo holgado; se recorta al final según donde terminó el contenido.
  const maxH = 2600;
  const canvas = createCanvas(WIDTH, maxH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, WIDTH, maxH);

  const monthName = data.monthLabel.split(" ")[0];
  let y = drawHeader(ctx, { tag: "Resumen mensual", title: `Hola ${data.userName}, así cerró ${monthName}`, subtitle: data.rangeLabel }) + 30;

  const gap = 20;
  const cardW = (CONTENT_W - gap * 2) / 3;
  const netPositive = data.net >= 0;
  drawKpiCard(ctx, PADDING, y, cardW, "Gastaste", money(data.totalExpense, data.currency), C.navy, changeSub(data.expenseChangePct, data.prevMonthLabel, true));
  drawKpiCard(ctx, PADDING + cardW + gap, y, cardW, "Ingresaste", money(data.totalIncome, data.currency), C.green600, changeSub(data.incomeChangePct, data.prevMonthLabel, false));
  drawKpiCard(
    ctx, PADDING + (cardW + gap) * 2, y, cardW, "Balance",
    `${netPositive ? "+" : "−"}${money(Math.abs(data.net), data.currency)}`,
    netPositive ? C.green600 : C.amber,
    { text: netPositive ? "Te sobró plata" : "Gastaste más de lo que entró", kind: netPositive ? "good" : "warn" }
  );
  y += 170 + 28;

  y = drawPaceCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  if (data.categories.length > 0) y = drawCategoryCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  if (data.topMerchants.length > 0) y = drawMerchantCard(ctx, PADDING, y, CONTENT_W, data) + 28;
  y = drawInsightBox(ctx, PADDING, y, CONTENT_W, insightText(data), data.categories[0]?.icon ?? "📊") + 36;
  drawFooterBrand(ctx, y);

  const out = createCanvas(WIDTH, Math.ceil(y + 30));
  out.getContext("2d").drawImage(canvas, 0, 0);
  return out.toBuffer("image/png");
}
