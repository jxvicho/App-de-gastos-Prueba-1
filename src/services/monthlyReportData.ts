import type { TransactionStatus } from "@prisma/client";
import { prisma } from "../config/prisma";
import { fmtNum } from "../utils/money";

// Perú no tiene horario de verano: offset fijo (igual que weeklyReportData.ts).
const LIMA_OFFSET_HOURS = 5;
const CONFIRMED_STATUSES: TransactionStatus[] = ["CONFIRMED", "AUTO_CONFIRMED"];
const DEFAULT_REPORT_CURRENCY = "PEN";

export const MONTH_NAMES_FULL_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MONTH_NAMES_SHORT_ES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** Fecha UTC que representa esa hora de pared en Lima (UTC-5 fijo). `month` puede salirse de 0-11 (Date.UTC lo normaliza). */
function limaWallClockToUtc(year: number, month: number, day: number, hour = 0): Date {
  return new Date(Date.UTC(year, month, day, hour + LIMA_OFFSET_HOURS, 0));
}

function toLimaParts(date: Date): { year: number; month: number; day: number } {
  const shifted = new Date(date.getTime() - LIMA_OFFSET_HOURS * 3_600_000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() };
}

export interface MonthRange {
  start: Date; // 1.º del mes 00:00 (Lima), inclusive
  end: Date; // 1.º del mes siguiente 00:00 (Lima), exclusive
  year: number;
  month: number; // 0-11
  days: number;
}

/** Mes COMPLETO anterior al de `reference` (el cron corre el día 1: reporta el mes que acaba de cerrar). */
export function previousMonthRange(reference: Date = new Date()): MonthRange {
  const { year, month } = toLimaParts(reference);
  return monthRange(year, month - 1);
}

export function monthRange(year: number, month: number): MonthRange {
  const start = limaWallClockToUtc(year, month, 1);
  const end = limaWallClockToUtc(year, month + 1, 1);
  const first = new Date(Date.UTC(year, month, 1));
  return { start, end, year: first.getUTCFullYear(), month: first.getUTCMonth(), days: new Date(Date.UTC(year, month + 1, 0)).getUTCDate() };
}

export function monthLabel(r: MonthRange): string {
  return `${MONTH_NAMES_FULL_ES[r.month]} ${r.year}`;
}

/** "1 - 31 oct 2026" */
export function monthRangeLabel(r: MonthRange): string {
  return `1 - ${r.days} ${MONTH_NAMES_SHORT_ES[r.month]} ${r.year}`;
}

/** "S/ 1,234.50" o "$ 10.00" (soles y dólares nunca se suman entre sí). */
export function formatMoneyPlain(amount: number, currency: string): string {
  return `${currency === "USD" ? "$" : "S/"} ${fmtNum(amount)}`;
}

interface RawTxn {
  amount: number;
  type: "EXPENSE" | "INCOME";
  categoryId: string | null;
  categoryName: string | null;
  categoryIcon: string | null;
  categoryColor: string | null;
  merchant: string | null;
  occurredAt: Date;
}

async function fetchConfirmed(userId: string, start: Date, end: Date, currency: string): Promise<RawTxn[]> {
  const rows = await prisma.transaction.findMany({
    where: { userId, status: { in: CONFIRMED_STATUSES }, deletedAt: null, currency, occurredAt: { gte: start, lt: end } },
    include: { category: true },
  });
  return rows.map((t) => ({
    amount: Number(t.amount),
    type: t.type,
    categoryId: t.categoryId,
    categoryName: t.category?.name ?? null,
    categoryIcon: t.category?.icon ?? null,
    categoryColor: t.category?.colorHex ?? null,
    merchant: t.merchant ?? null,
    occurredAt: t.occurredAt,
  }));
}

const isCountedExpense = (t: RawTxn) => t.type === "EXPENSE" && t.categoryName !== "No considerar";
const sumExpense = (rows: RawTxn[]) => rows.filter(isCountedExpense).reduce((a, t) => a + t.amount, 0);
const sumIncome = (rows: RawTxn[]) => rows.filter((t) => t.type === "INCOME").reduce((a, t) => a + t.amount, 0);

function percentChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

/** Gasto acumulado día a día (índice 0 = día 1). Los días sin gasto repiten el acumulado anterior. */
function cumulativeByDay(rows: RawTxn[], days: number): number[] {
  const perDay = new Array<number>(days).fill(0);
  for (const t of rows) {
    if (!isCountedExpense(t)) continue;
    const d = toLimaParts(t.occurredAt).day;
    if (d >= 1 && d <= days) perDay[d - 1] += t.amount;
  }
  let acc = 0;
  return perDay.map((v) => (acc += v));
}

export interface MonthlyCategory {
  name: string;
  icon: string;
  colorHex: string;
  amount: number;
  pct: number; // % del gasto total del mes
  prevAmount: number; // lo mismo en el mes anterior (0 si no gastó)
}

export interface MonthlyMerchant {
  name: string;
  amount: number;
  count: number;
}

export interface MonthlyReportData {
  userName: string;
  currency: string;
  monthLabel: string; // "octubre 2026"
  rangeLabel: string; // "1 - 31 oct 2026"
  prevMonthLabel: string; // "septiembre"
  daysInMonth: number;
  totalExpense: number;
  totalIncome: number;
  net: number; // ingresos - gastos
  expenseChangePct: number | null;
  incomeChangePct: number | null;
  hasPrevMonth: boolean;
  dailyAvg: number;
  cumulative: number[]; // gasto acumulado por día del mes reportado
  prevCumulative: number[]; // lo mismo del mes anterior (puede tener otra longitud)
  budget: number | null; // presupuesto total del mes (null = no configurado)
  categories: MonthlyCategory[]; // top 5 + "Otras", de mayor a menor
  topMerchants: MonthlyMerchant[]; // top 3
  peakDay: { day: number; amount: number } | null;
  biggestExpense: { merchant: string; amount: number } | null;
  txnCount: number;
  hasAnyMovement: boolean;
}

const OTHER_ICON = "🔖";
const FALLBACK_ICON = "🏷️";

export async function getCurrenciesWithMovement(userId: string, start: Date, end: Date): Promise<string[]> {
  const rows = await prisma.transaction.findMany({
    where: { userId, status: { in: CONFIRMED_STATUSES }, deletedAt: null, occurredAt: { gte: start, lt: end } },
    distinct: ["currency"],
    select: { currency: true },
  });
  return rows.map((r) => r.currency);
}

/** Arma los datos del reporte mensual de UN usuario, UN mes completo y UNA moneda. */
export async function buildMonthlyReportData(
  userId: string,
  userName: string,
  range: MonthRange,
  currency: string = DEFAULT_REPORT_CURRENCY
): Promise<MonthlyReportData> {
  const prev = monthRange(range.year, range.month - 1);
  const [rows, prevRows, budget] = await Promise.all([
    fetchConfirmed(userId, range.start, range.end, currency),
    fetchConfirmed(userId, prev.start, prev.end, currency),
    prisma.budget.findFirst({
      where: { userId, scope: "PERSONAL", periodStart: { lte: range.start }, periodEnd: { gte: range.start }, currency },
    }),
  ]);

  const totalExpense = sumExpense(rows);
  const totalIncome = sumIncome(rows);
  const prevExpense = sumExpense(prevRows);
  const prevIncome = sumIncome(prevRows);

  // Categorías (solo gasto contado), top 5 + "Otras".
  const byCat = new Map<string, { name: string; icon: string; colorHex: string; amount: number; prevAmount: number }>();
  const keyOf = (t: RawTxn) => t.categoryId ?? "sin-categoria";
  for (const t of rows) {
    if (!isCountedExpense(t)) continue;
    const e = byCat.get(keyOf(t)) ?? { name: t.categoryName ?? "Sin categoría", icon: t.categoryIcon ?? FALLBACK_ICON, colorHex: t.categoryColor ?? "#757575", amount: 0, prevAmount: 0 };
    e.amount += t.amount;
    byCat.set(keyOf(t), e);
  }
  for (const t of prevRows) {
    if (!isCountedExpense(t)) continue;
    const e = byCat.get(keyOf(t));
    if (e) e.prevAmount += t.amount;
  }
  const sorted = [...byCat.values()].sort((a, b) => b.amount - a.amount);
  const withPct = (c: { name: string; icon: string; colorHex: string; amount: number; prevAmount: number }): MonthlyCategory => ({
    ...c,
    pct: totalExpense > 0 ? Math.round((c.amount / totalExpense) * 100) : 0,
  });
  const top = sorted.slice(0, 5).map(withPct);
  const rest = sorted.slice(5);
  const restTotal = rest.reduce((a, c) => a + c.amount, 0);
  const categories =
    restTotal > 0
      ? [...top, withPct({ name: "Otras", icon: OTHER_ICON, colorHex: "#90A4AE", amount: restTotal, prevAmount: rest.reduce((a, c) => a + c.prevAmount, 0) })]
      : top;

  // Comercios con más gasto.
  const byMerchant = new Map<string, MonthlyMerchant>();
  for (const t of rows) {
    if (!isCountedExpense(t) || !t.merchant) continue;
    const key = t.merchant.trim().toLowerCase();
    const e = byMerchant.get(key) ?? { name: t.merchant.trim(), amount: 0, count: 0 };
    e.amount += t.amount;
    e.count += 1;
    byMerchant.set(key, e);
  }
  const topMerchants = [...byMerchant.values()].sort((a, b) => b.amount - a.amount).slice(0, 3);

  const cumulative = cumulativeByDay(rows, range.days);
  const prevCumulative = cumulativeByDay(prevRows, prev.days);

  // Día de mayor gasto y mayor gasto individual.
  const perDay = new Array<number>(range.days).fill(0);
  let biggest: { merchant: string; amount: number } | null = null;
  for (const t of rows) {
    if (!isCountedExpense(t)) continue;
    const d = toLimaParts(t.occurredAt).day;
    if (d >= 1 && d <= range.days) perDay[d - 1] += t.amount;
    if (!biggest || t.amount > biggest.amount) biggest = { merchant: t.merchant?.trim() || t.categoryName || "Sin nombre", amount: t.amount };
  }
  let peakDay: { day: number; amount: number } | null = null;
  perDay.forEach((amount, i) => {
    if (amount > 0 && (!peakDay || amount > peakDay.amount)) peakDay = { day: i + 1, amount };
  });

  return {
    userName,
    currency,
    monthLabel: monthLabel(range),
    rangeLabel: monthRangeLabel(range),
    prevMonthLabel: MONTH_NAMES_FULL_ES[prev.month],
    daysInMonth: range.days,
    totalExpense,
    totalIncome,
    net: totalIncome - totalExpense,
    expenseChangePct: percentChange(totalExpense, prevExpense),
    incomeChangePct: percentChange(totalIncome, prevIncome),
    hasPrevMonth: prevRows.length > 0,
    dailyAvg: totalExpense / range.days,
    cumulative,
    prevCumulative,
    budget: budget ? Number(budget.totalAmount) : null,
    categories,
    topMerchants,
    peakDay,
    biggestExpense: biggest,
    txnCount: rows.length,
    hasAnyMovement: rows.length > 0,
  };
}
