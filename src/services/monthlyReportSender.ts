import { PetType } from "@prisma/client";
import { env } from "../config/env";
import { isAccessRestricted } from "./billing";
import { isWindowOpen, sendImageMessage, sendTemplateWithImage, sanitizeTemplateParam } from "./whatsapp";
import { buildMonthlyReportData, formatMoneyPlain, getCurrenciesWithMovement, MonthRange } from "./monthlyReportData";
import { buildMonthlyReportImage } from "./monthlyReportImage";
import { petIntroPhrase } from "../utils/pet";
import { recordWebBotMessage } from "./webChatNotify";

// PEN primero (moneda por defecto); soles y dólares nunca se mezclan.
const CURRENCY_ORDER = ["PEN", "USD"];

/** Cuerpo de la plantilla `gastia_resumen_mensual` (docs/plantillas-whatsapp.md); también sirve de pie de foto dentro de la ventana. */
function monthlyBody(v: { firstName: string; petIntro: string; monthName: string; spent: string; income: string; top: string }): string {
  const c = sanitizeTemplateParam;
  return (
    `Hola ${c(v.firstName)}, soy ${c(v.petIntro)}. Este es tu resumen de ${c(v.monthName)}: ` +
    `gastaste ${c(v.spent)}, ingresaste ${c(v.income)} y tu categoría con más gasto fue ${c(v.top)}. ` +
    `Revisa el detalle completo en tu dashboard de Gastia.`
  );
}

/** Manda el/los reporte(s) mensual(es) por WhatsApp a UN usuario (una imagen por moneda con movimiento). */
export async function sendMonthlyReportToUser(
  user: { id: string; name: string; phoneNumber: string | null; petType: PetType; petName: string | null },
  range: MonthRange
): Promise<void> {
  if (!user.phoneNumber) return;
  if (await isAccessRestricted(user.id)) return;

  const present = await getCurrenciesWithMovement(user.id, range.start, range.end);
  // Sin movimientos no se manda nada: un "resumen" vacío un día 1 solo es ruido (y gasta una plantilla).
  if (present.length === 0) return;
  const currencies = CURRENCY_ORDER.filter((c) => present.includes(c));

  const windowOpen = await isWindowOpen(user.phoneNumber);
  if (!windowOpen && !env.WHATSAPP_TEMPLATE_MONTHLY) {
    console.warn(`📆 Reporte mensual: ${user.name} tiene la ventana cerrada y WHATSAPP_TEMPLATE_MONTHLY no está configurada; solo recibe el chat web.`);
    return;
  }
  const firstName = user.name.trim().split(/\s+/)[0] || "Hola";
  const petIntro = petIntroPhrase(user.petType, user.petName);

  for (const currency of currencies) {
    const data = await buildMonthlyReportData(user.id, user.name, range, currency);
    const image = buildMonthlyReportImage(data);
    const monthName = data.monthLabel;
    const spent = formatMoneyPlain(data.totalExpense, currency);
    const income = formatMoneyPlain(data.totalIncome, currency);
    const top = data.categories.find((c) => c.name !== "Otras")?.name ?? "ninguna";
    if (windowOpen) {
      await sendImageMessage(user.phoneNumber, image, monthlyBody({ firstName, petIntro, monthName, spent, income, top }), { kind: "monthly_report" });
    } else {
      await sendTemplateWithImage(
        user.phoneNumber,
        env.WHATSAPP_TEMPLATE_MONTHLY,
        env.WHATSAPP_TEMPLATE_LANG,
        image,
        [firstName, petIntro, monthName, spent, income, top],
        { kind: "monthly_report" }
      );
    }
  }
}

/** Versión en texto para el chat web (sin costo de Meta). */
export async function sendMonthlyReportToWebChat(
  user: { id: string; name: string; petType: PetType; petName: string | null },
  range: MonthRange
): Promise<void> {
  if (!env.WEB_CHAT_ENABLED) return;
  if (await isAccessRestricted(user.id)) return;
  const present = await getCurrenciesWithMovement(user.id, range.start, range.end);
  if (present.length === 0) return;
  const firstName = user.name.trim().split(/\s+/)[0] || "Hola";
  const petIntro = petIntroPhrase(user.petType, user.petName);

  for (const currency of CURRENCY_ORDER.filter((c) => present.includes(c))) {
    const d = await buildMonthlyReportData(user.id, user.name, range, currency);
    const f = (n: number) => formatMoneyPlain(n, currency);
    const change = (pct: number | null) => (pct === null ? "" : ` (${pct >= 0 ? "▲" : "▼"} ${Math.abs(pct)}% vs. ${d.prevMonthLabel})`);
    const lines: string[] = [
      `📆 *Tu resumen mensual* · ${d.monthLabel}${currency === "USD" ? " · Dólares" : ""}`,
      "",
      `Hola ${firstName}, soy ${petIntro}.`,
      "",
      `💸 *Gastaste:* ${f(d.totalExpense)}${change(d.expenseChangePct)}`,
    ];
    if (d.totalIncome > 0) lines.push(`💰 *Ingresaste:* ${f(d.totalIncome)}${change(d.incomeChangePct)}`);
    lines.push(`${d.net >= 0 ? "🟢" : "🟠"} *Balance:* ${d.net >= 0 ? "+" : "−"}${f(Math.abs(d.net))}`);
    lines.push(`📈 *Promedio diario:* ${f(d.dailyAvg)}`);
    if (d.budget) lines.push(`🎯 *Presupuesto:* ${f(d.budget)} (${d.totalExpense > d.budget ? "te pasaste" : "dentro del presupuesto"})`);
    if (d.peakDay) lines.push(`📅 *Día de más gasto:* ${d.peakDay.day} (${f(d.peakDay.amount)})`);
    if (d.categories.length) {
      lines.push("", "*Por categoría*");
      for (const c of d.categories) lines.push(`· ${c.icon} ${c.name}: ${f(c.amount)} (${c.pct}%)`);
    }
    if (d.topMerchants.length) {
      lines.push("", "*Dónde más gastaste*");
      for (const m of d.topMerchants) lines.push(`· ${m.name}: ${f(m.amount)}`);
    }
    lines.push("", "Revisa el detalle en tu dashboard.");
    await recordWebBotMessage(user.id, lines.join("\n"));
  }
}
