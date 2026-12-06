import { isAccessRestricted } from "./billing";
import { getEffectivePlan } from "./plans";
import { PLAN_FEATURES } from "../config/plans";
import { fmtNum } from "../utils/money";
import { RULE_ORDER_BY, topRulePosition } from "./ruleOrder";
import type { Transaction } from "@prisma/client";
import { prisma } from "../config/prisma";
import { env } from "../config/env";
import { sendInteractiveButtons, sendTextMessage, sendTemplateMessage, isWindowOpen, isWebChannel, runInWebChannel, queueWebButtons, WebReply, beginTxnContext, setCurrentTxn, findTxnIdForMessage } from "./whatsapp";
import { downloadWhatsappMedia } from "./whatsappMedia";
import { recordWebBotMessage } from "./webChatNotify";
import { findEquivalentRule } from "./ruleDedup";
import { extractTransferFromImage, extractReceiptFromImage, extractManualTransactionFromText, transcribeAudio } from "./gemini";
import { sendWeeklyReportToUser } from "./weeklyReportSender";
import { currentWeekStart } from "./weeklyReportData";
import { ALL_DEFAULT_CATEGORIES } from "../utils/defaultCategories";
import { normalizeText } from "../utils/text";
import { getPetLabel, PetPersona } from "../utils/pet";

const CONFIRM_WORDS = new Set(["si", "s", "yes", "confirmar"]);
const REJECT_WORDS = new Set(["no", "n"]);

// Palabras/frases típicas de confirmación dentro de un mensaje más largo —
// "anotar" es literalmente el texto del botón "✅ Anotar" (ver BUTTON_ID_CONFIRM
// más abajo). A diferencia de CONFIRM_WORDS (que exige que el mensaje
// completo sea exactamente una de esas palabras), esto reconoce frases
// naturales como "sí anotar", "dale, anótalo", "confirmar por favor".
const CONFIRM_INTENT_PATTERNS = [
  /\bsi\b/, /\bs\b/, /\byes\b/, /\bconfirmar\b/, /\bconfirmalo\b/,
  /\banotar\b/, /\banotalo\b/, /\banotarlo\b/, /\bdale\b/, /\bok\b/, /\bokay\b/,
];

/**
 * ¿El mensaje CONTIENE una palabra/frase de confirmación típica? Excluye
 * negaciones ("no anotar", "no confirmes", "no lo registres") para no
 * confundirlas con una confirmación. NO usar esto donde haya que elegir
 * ENTRE VARIAS transacciones candidatas sin otra señal — para eso sigue
 * existiendo el chequeo estricto con CONFIRM_WORDS.has() a secas (ver el
 * fallback de "varias pendientes" en handleIncomingMessage), porque ahí sí
 * haría falta adivinar cuál de todas, y una detección más laxa reintroduciría
 * los bugs de identificación de la Fase 3.
 */
// Saludos sueltos ("hola", "buenas", "hey"...) sin ningún otro contenido —
// se exige que sea (casi) todo el mensaje, para no tragarse un saludo
// seguido de un pedido real ("hola, gasté 20 soles en el grifo"): si el
// mensaje trae un número o es muy largo, ya no es un saludo suelto.
const GREETING_PHRASES = [
  "hola", "holaa", "holaaa", "holaa", "hello", "hey", "ola",
  "buenas", "buenos dias", "buenas tardes", "buenas noches", "buen dia",
  "que tal", "como estas", "como andas", "que hay",
  // Pedidos de ayuda: se responden con el mismo menú (lo usa el chip "¿Qué puedes hacer?" del chat web).
  "que puedes hacer", "que sabes hacer", "que haces", "ayuda", "ayudame", "menu", "como funcionas", "como funciona",
  "en que me ayudas", "en que puedes ayudarme",
];
function detectGreetingIntent(normalizedText: string): boolean {
  // Quita puntuación final típica (!, ., ,, ¿?) para que "hola!" o "hola," también calcen.
  const trimmed = normalizedText.replace(/^[¿¡]+/, "").replace(/[!¡.,¿?]+$/g, "").trim();
  if (!trimmed || trimmed.length > 25 || /\d/.test(trimmed)) return false;
  return GREETING_PHRASES.some((phrase) => trimmed === phrase || trimmed.startsWith(`${phrase} `));
}

// Agradecimientos sueltos ("gracias", "muchas gracias", "genial, gracias", un 👍…). Se exige que sea TODO el mensaje, y
// se excluyen a propósito "ok", "listo", "dale", "sí"… solos (son confirmaciones) y "ok gracias"/"no gracias" (los
// resuelven los flujos de confirmación existentes).
const THANKS_TEXT_RE = new RegExp(
  "^(?:(?:muchas|muchisimas|mil|un millon de|miles de)\\s+)?gracias(?:\\s+(?:totales|por todo|por la ayuda|por avisarme|de nuevo|nuevamente|gastia|bot|amigo|crack))?$" +
  "|^(?:thanks|thank you|thx|te agradezco|se agradece|muy amable)$" +
  "|^(?:genial|perfecto|excelente|listo|vale|bueno|buenisimo|super|bacan|chevere)\\s+(?:muchas\\s+)?gracias$"
);
const THANKS_EMOJI_RE = /^(?:[\u{1F44D}\u{1F64F}\u{1F44F}\u{1F64C}\u{1F4AA}\u{1F91D}\u{2764}\u{1F60A}\u{1F601}\u{1F642}\u{1F60D}\u{1F970}\u{1F525}]\uFE0F?[\u{1F3FB}-\u{1F3FF}]?\s*){1,5}$/u;

function detectThanksIntent(normalizedText: string, allowEmojiOnly: boolean): boolean {
  const t = normalizedText.replace(/^[¡¿]+/, "").trim();
  if (!t || t.length > 40) return false;
  if (THANKS_EMOJI_RE.test(t)) return allowEmojiOnly;
  const words = t.replace(/[\s!¡.,¿?]+$/g, "").replace(/[\s\p{Extended_Pictographic}\uFE0F\u{1F3FB}-\u{1F3FF}]+$/gu, "").trim();
  if (!words || isPlainYes(words) || isPlainNo(words)) return false;
  return THANKS_TEXT_RE.test(words);
}

function buildThanksReply(userName: string, petLabel: PetPersona | null): string {
  const firstName = userName?.trim().split(/\s+/)[0] ?? "";
  const e = petLabel ? petLabel.emoji : "😊";
  const options = [
    `¡De nada${firstName ? ", " + firstName : ""}! ${e} Aquí estoy para lo que necesites.`,
    `¡Con gusto! ${e} Cualquier cosa me dices.`,
    `¡A ti! ${e} Para eso estoy: cuando quieras anotar o consultar algo, escríbeme.`,
    `¡Un gusto ayudarte${firstName ? ", " + firstName : ""}! ${e}`,
  ];
  return options[Math.floor(Math.random() * options.length)];
}

/** Saludo cálido + mini-menú de lo que Gastia puede hacer, en vez de cualquier intento de adivinar una transacción. */
function buildGreetingReply(userName: string, petLabel: PetPersona | null): string {
  const firstName = userName?.trim().split(/\s+/)[0] ?? "";
  // Emoji real de la mascota elegida (🐶/🐱/🦫/🐷) en vez de uno fijo — y
  // si el usuario desactivó la mascota, se presenta como "Gastia" a secas,
  // sin inventarle ningún animal.
  const who = petLabel ? `${petLabel.emoji} ${petLabel.name}` : "Gastia";
  const saludo = firstName ? `¡Hola, ${firstName}!` : "¡Hola!";

  return (
    `${saludo} 👋 Soy ${who}, tu asistente de gastos.\n\n` +
    `¿En qué te ayudo? 😊\n\n` +
    `*Registrar* (escribiendo o con una 🎤 nota de voz)\n` +
    `💸 *Un gasto* — ej. "gasté 20 soles en el grifo"\n` +
    `💰 *Un ingreso* — ej. "me depositaron 100 soles"\n` +
    `📸 *Una captura* — mándame la foto de un pago y la leo\n\n` +
    `*Consultar*\n` +
    `📊 *Resumen* — ej. "resumen de hoy", "de la semana" o "de octubre"\n` +
    `🏷️ *Por categoría* — ej. "cuánto gasté en comida"\n` +
    `🔎 *Por comercio* — ej. "gastos en Rappi"\n` +
    `📋 *Pendientes* — "muéstrame los pendientes" y los apruebas o rechazas\n\n` +
    `*Automatizar*\n` +
    `⚙️ *Reglas* — ej. "todo gasto en Taxi va a Transporte"\n\n` +
    `Yo también leo tus correos del banco y te aviso cuando haya algo por confirmar. ✅`
  );
}

function detectConfirmWordIntent(normalizedText: string): boolean {
  const hasNegation = /\bno\s+(lo\s+)?(anot\w*|confirm\w*|regist\w*)\b/.test(normalizedText);
  if (hasNegation) return false;
  return CONFIRM_INTENT_PATTERNS.some((pattern) => pattern.test(normalizedText));
}

/**
 * "Sí" / "No" a secas para responder a una pregunta de confirmación DESTRUCTIVA (eliminar/restaurar).
 * Más estricto a propósito que detectConfirmWordIntent: "anotar en transporte" NO es un sí a
 * "¿Quieres eliminarlo?" (bug real: una pregunta vieja sin responder eliminó un gasto).
 */
function isPlainYes(normalizedText: string): boolean {
  const t = normalizedText.trim();
  if (/^(si|sí)[\s,.!]+(eliminalo|elimínalo|borralo|bórralo|eliminar|borrar|restauralo|restáuralo|restaurar)[\s.!]*$/.test(t)) return true;
  return /^(si|sí|s|yes|ok|okay|dale|claro|eliminar|eliminalo|elimínalo|borrar|borralo|bórralo|restaurar|restauralo|restáuralo|confirmo)(\s+(lo|por favor|gracias))?[\s.!]*$/.test(t);
}
function isPlainNo(normalizedText: string): boolean {
  return /^(no|nop|nel|cancelar|cancela|dejalo|déjalo|olvidalo|olvídalo|nada)(\s+(gracias|por favor))?[\s.!]*$/.test(normalizedText.trim());
}

const BUTTON_ID_CONFIRM = "txn_confirm";
const BUTTON_ID_REJECT = "txn_reject";
const BUTTON_ID_IMAGE_EXPENSE = "img_expense";
const BUTTON_ID_IMAGE_TRANSFER = "img_transfer";
const BUTTON_ID_IMAGE_INCOME = "img_income";

// Mapeamos por nombre de categoría para no reinventar íconos que ya
// existen en el catálogo real de categorías (DEFAULT_CATEGORIES).
const CATEGORY_ICON_BY_NAME = new Map(ALL_DEFAULT_CATEGORIES.map((c) => [c.name, c.icon]));
const FALLBACK_CATEGORY_ICON = "🏷️";

const MONTH_NAMES_ES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const DAY_NAMES_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function sameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatTotalsByCurrency(items: { currency: string; amount: number }[]): string {
  const totals = new Map<string, number>();
  for (const it of items) totals.set(it.currency, (totals.get(it.currency) ?? 0) + it.amount);
  return [...totals.entries()].map(([currency, amount]) => `${currency} ${fmtNum(amount)}`).join(" + ");
}

/**
 * Igual que formatTotalsByCurrency, pero separa primero por tipo (gasto vs.
 * ingreso) antes de sumar por moneda — sumarlos juntos falsea el total (ej.
 * un ingreso pendiente de S/2200 tapando S/297 de gastos pendientes, ambos
 * en soles, en una sola cifra "S/ 2497.30" que no dice nada útil). Se omite
 * la línea de un tipo si no hay ningún movimiento de ese tipo.
 */
function formatPendingTotalsByType(items: { type: string; currency: string; amount: number }[]): string {
  const expenses = items.filter((it) => it.type === "EXPENSE");
  const incomes = items.filter((it) => it.type === "INCOME");
  const lines: string[] = [];
  if (expenses.length > 0) lines.push(`Gastos: ${formatTotalsByCurrency(expenses)}`);
  if (incomes.length > 0) lines.push(`Ingresos: ${formatTotalsByCurrency(incomes)}`);
  return lines.join("\n");
}

// Alias/sinónimos en español (sin tildes, minúsculas) para reconocer una
// corrección de categoría escrita en texto libre, ej. "anótalo en comidas".
const CATEGORY_ALIASES: Record<string, string[]> = {
  "Yape / Plin": ["yape", "plin", "billetera digital"],
  "Alimentación": ["comida", "comidas", "super", "supermercado", "restaurante", "almuerzo", "mercado", "delivery"],
  "Servicios y utilities": ["servicios", "luz", "agua", "internet", "telefono", "celular", "utilities", "utility"],
  "Otros comercios": ["otros", "otros comercios", "comercio", "tienda"],
  Transporte: ["taxi", "uber", "pasaje", "movilidad", "transporte", "combustible", "gasolina", "grab", "cabify"],
  Salud: ["salud", "farmacia", "medico", "doctor", "clinica", "medicina", "botica"],
  "Movimientos financieros": ["transferencia", "prestamo", "tarjeta", "financiero", "financieros"],
  Ingresos: ["ingreso", "ingresos", "sueldo", "deposito", "cobro"],
  "No considerar": ["no considerar", "ignorar", "excluir"],
};

// Frases que indican intención de RECHAZAR un movimiento PENDING_CONFIRMATION
// identificado por detalles, ej. "descarta el gasto de 4 soles a Virgilio".
// Ojo: "eliminar/borrar/anular/quitar" NO están acá — esas van en
// DELETE_CONFIRMED_INTENT_PHRASES, porque son verbos que un usuario usa
// naturalmente para pedir borrar algo que YA quedó registrado (CONFIRMED),
// no para descartar algo que todavía está pendiente. Mantenerlos separados
// evita ambigüedad entre "descarta" y "elimina".
const REJECT_INTENT_PHRASES = [
  "descarta", "descartar", "no lo anotes", "no la anotes", "no anotar", "no anoto",
  "cancela", "cancelar", "ignoralo", "ignora",
];

// Frases que indican intención de ELIMINAR un gasto que YA está CONFIRMED
// (acción destructiva/irreversible — se distingue de "rechazar" un pendiente).
const DELETE_CONFIRMED_INTENT_PHRASES = [
  "eliminar", "elimina", "borrar", "borra", "anular", "anula", "anulalo",
  "deshacer", "deshaz", "quita", "quitalo", "remueve", "remover",
];

type PendingTransaction = Transaction & { category: { name: string } | null };

// Palabras de relleno que no deben tratarse como parte de un nombre de
// comercio/persona al buscar una transacción por lenguaje natural.
const DETAIL_SEARCH_STOPWORDS = new Set([
  "el", "la", "los", "las", "de", "del", "a", "al", "en", "con", "por", "para", "que", "es",
  "fue", "un", "una", "y", "o", "mi", "me", "lo", "le",
  "gasto", "gastos", "movimiento", "transaccion", "pago", "compra",
  "anotar", "anota", "anotalo", "anotarlo", "registra", "registrar", "confirmar", "confirma",
  "hoy", "ayer", "anteayer", "soles", "sol", "pen", "s",
  "este", "esta", "ese", "esa", "eso", "cual", "es", "va", "real", "seguro", "si",
  "descarta", "descartar", "borra", "borrar", "elimina", "eliminar", "cancela", "cancelar", "quita", "quitar",
  "anular", "anula", "anulalo", "deshacer", "deshaz", "quitalo", "remueve", "remover", "ignoralo", "ignora",
  // Palabras de relleno de las frases de "confirmar de nuevo" / restaurar
  // (ej. "anótalo de nuevo", "vuelve a considerarlo") — sin esto, "nuevo"
  // o "vuelve" se tratan como si fueran parte del nombre del comercio.
  "nuevo", "nuevamente", "vuelve", "volver", "registralo", "confirmalo",
  "considera", "considerar", "realidad", "otra", "vez", "favor",
  // Verbos de "recategorizar" (ver RECATEGORIZE_INTENT_VERBS) — sin esto,
  // "cambia"/"mueve"/"corrige" se tratarían como parte del nombre buscado.
  "cambia", "cambiar", "mueve", "muevelo", "mover", "corrige", "corrigelo", "corregir",
  "recategoriza", "recategorizalo", "recategorizar", "reclasifica", "reclasificalo", "reclasificar",
]);

/** Extrae del texto normalizado palabras "de contenido" (posibles nombres de comercio/persona). */
function extractNameCandidates(normalizedText: string): string[] {
  return normalizedText
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !DETAIL_SEARCH_STOPWORDS.has(w) && !/^\d+$/.test(w));
}

/**
 * Palabras de contenido de un texto libre (sin tildes, minúsculas, sin
 * puntuación), ignorando las de una sola letra — para no exigir que el
 * usuario adivine iniciales sueltas que no escribió.
 */
function toContentWords(text: string): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9ñ]+/)
    .filter((w) => w.length > 1);
}

/**
 * ¿El texto (comercio, o comercio+descripción) contiene TODAS las palabras
 * dadas, en cualquier orden/posición, no necesariamente contiguas? Los
 * datos bancarios reales suelen traer nombres con iniciales de segundo
 * nombre en medio (ej. "Ingrid F Chavez D"), así que buscar la frase
 * completa como un solo substring contiguo fallaba si el usuario no
 * escribía esa inicial (ej. "Ingrid Chavez"). Se usa tanto para la consulta
 * por comercio (findConfirmedByMerchant) como para la identificación de
 * transacciones por detalles (findTransactionsByDetails), para no dejar el
 * mismo bug corregido en un lugar y vivo en el otro.
 */
function textContainsAllWords(haystackText: string, words: string[]): boolean {
  if (words.length === 0) return false;
  const haystack = normalizeText(haystackText);
  return words.every((word) => haystack.includes(word));
}

/**
 * "Ahora" en hora de pared de Lima (UTC-5 fijo), representado como un Date cuyos
 * getters locales (contenedor en UTC) dan la fecha/hora de Lima. Sin esto, desde
 * las 7 pm de Lima "hoy" ya era el día siguiente.
 */
function limaNow(): Date {
  return new Date(Date.now() - 5 * 3600_000);
}
const LIMA_OFFSET_MS = 5 * 3600_000;
const COUNTED_STATUSES = ["CONFIRMED", "AUTO_CONFIRMED"] as const;
/**
 * Hora de pared de Lima de un movimiento: los de correo guardan la hora de Lima como
 * si fuera UTC; los manuales/WhatsApp/chat guardan el instante real.
 */
function limaWallTime(t: { occurredAt: Date; source?: string | null }): Date {
  return String(t.source ?? "").startsWith("EMAIL") ? t.occurredAt : new Date(t.occurredAt.getTime() - LIMA_OFFSET_MS);
}

/**
 * "hoy"/"ayer"/"anteayer" -> rango [inicio, fin) que cubre TODOS los días
 * mencionados (ej. "hoy y ayer" -> desde el inicio de ayer hasta el fin de hoy).
 */
function extractDateRange(normalizedText: string): { start: Date; end: Date } | undefined {
  const now = limaNow();
  const offsets: number[] = [];
  if (/\bhoy\b/.test(normalizedText)) offsets.push(0);
  if (/\bayer\b/.test(normalizedText)) offsets.push(1);
  if (/\banteayer\b/.test(normalizedText)) offsets.push(2);
  if (offsets.length === 0) return undefined;

  const maxOffset = Math.max(...offsets);
  const minOffset = Math.min(...offsets);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - maxOffset);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - minOffset + 1);
  return { start, end };
}

/** "S/4.00", "PEN 4.50", "4 soles" -> 4 / 4.5. Como último recurso, un número suelto. */
function extractAmount(normalizedText: string): number | undefined {
  const currencyPrefixed = normalizedText.match(/(?:s\/\.?|pen)\s*(\d+(?:[.,]\d{1,2})?)/);
  if (currencyPrefixed) return parseFloat(currencyPrefixed[1].replace(",", "."));

  const currencySuffixed = normalizedText.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:soles|sol)\b/);
  if (currencySuffixed) return parseFloat(currencySuffixed[1].replace(",", "."));

  const bareNumber = normalizedText.match(/\b(\d+(?:[.,]\d{1,2})?)\b/);
  if (bareNumber) return parseFloat(bareNumber[1].replace(",", "."));

  return undefined;
}

interface DetailQuery {
  amount?: number;
  dateRange?: { start: Date; end: Date };
  nameCandidates: string[];
}

function extractDetailQuery(normalizedText: string): DetailQuery {
  return {
    amount: extractAmount(normalizedText),
    dateRange: extractDateRange(normalizedText),
    nameCandidates: extractNameCandidates(normalizedText),
  };
}

/** Mencionar monto o fecha es una señal específica; mencionar solo un nombre no lo es tanto. */
function hasStrongDetailSignal(query: DetailQuery): boolean {
  return query.amount !== undefined || query.dateRange !== undefined;
}

function detectRejectIntent(normalizedText: string): boolean {
  return REJECT_INTENT_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

function detectDeleteConfirmedIntent(normalizedText: string): boolean {
  return DELETE_CONFIRMED_INTENT_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

// Verbos que piden RECATEGORIZAR un gasto ya CONFIRMED, identificado por
// detalles (ej. "cambia el gasto de Oscar Saavedra a Yape/Plin") — no es
// destructivo (no pierde datos), así que un match único se aplica directo,
// sin pedir confirmación extra como sí hace eliminar.
const RECATEGORIZE_INTENT_VERBS = [
  "cambia", "cambiar", "mueve", "muevelo", "mover", "corrige", "corrigelo", "corregir",
  "recategoriza", "recategorizalo", "recategorizar", "reclasifica", "reclasificalo", "reclasificar",
];
function detectRecategorizeIntent(normalizedText: string): boolean {
  return RECATEGORIZE_INTENT_VERBS.some((verb) => normalizedText.includes(verb));
}

// Frases para revertir un REJECTED de vuelta a CONFIRMED (swipe-reply a una
// notificación vieja diciendo que, después de todo, sí se debe anotar).
const REVERT_TO_CONFIRMED_PHRASES = [
  "anotalo", "anotar", "registralo", "registrar", "si anotalo", "en realidad si",
  "vuelve a anotar", "anotalo de nuevo", "confirmalo", "si registralo",
  "considera", "considerar", "vuelve a considerar",
];

function detectConfirmIntent(normalizedText: string): boolean {
  return detectConfirmWordIntent(normalizedText) || REVERT_TO_CONFIRMED_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

// Frases que piden ver TODAS las PENDING_CONFIRMATION del usuario, sin
// filtro de comercio ni de fecha — distinto del resumen normal (que es
// sobre lo ya CONFIRMED en un período) y de la consulta por comercio (que
// sí filtra por comercio). Se detecta ANTES que el resumen normal porque
// "resumen de pendientes" también contiene "resumen de", una de las
// SUMMARY_INTENT_PHRASES de abajo — si no se chequeara primero, el resumen
// normal se la comería.
const PENDING_SUMMARY_INTENT_PHRASES = [
  "pendientes de confirmar", "pendiente de confirmar", "pendientes por confirmar",
  // "aceptar" es sinónimo de "confirmar" en todo el bot (ver
  // APPROVE_ALL_PENDING_VERBS), pero faltaba acá: "pendientes de/por aceptar"
  // caía al fallback genérico en vez de reconocerse como este intent.
  "pendientes de aceptar", "pendiente de aceptar", "pendientes por aceptar",
  "que tengo pendiente", "que tengo pendientes", "cuantos pendientes", "cuantas pendientes",
  "gastos que no he confirmado", "gastos sin confirmar", "movimientos sin confirmar",
  "resumen de pendientes", "que falta confirmar", "que me falta confirmar", "movimientos pendientes",
  // Variantes con "confirmaciones" en vez de (o además de) "pendiente(s)" —
  // ej. "qué confirmaciones tengo pendientes" no calzaba con ninguna frase
  // de arriba y caía al fallback genérico de identificación de transacción.
  "confirmaciones pendientes", "que confirmaciones tengo", "cuantas confirmaciones tengo",
];

function detectPendingSummaryIntent(normalizedText: string): boolean {
  if (PENDING_SUMMARY_INTENT_PHRASES.some((phrase) => normalizedText.includes(phrase))) {
    return true;
  }
  // Respaldo con regex para frases donde se mete una palabra entre medio,
  // ej. "que GASTOS tengo pendientes de aceptar" — no calza con "que tengo
  // pendientes" como substring literal porque "gastos" rompe la secuencia.
  if (/\bque\b[\s\S]*\btengo\b[\s\S]*\bpendient/.test(normalizedText)) return true;

  // Pedidos naturales de "ver" los pendientes, ej. "y me puedes mostrar los
  // pendientes", "ver pendientes", "dame mis pendientes", "cuáles están
  // pendientes", "tengo algo pendiente?". Se excluyen verbos de ACCIÓN sobre
  // pendientes (aprobar/rechazar/dejar...), que los resuelven otros flujos.
  if (!/\b(aprueb\w*|acept\w*|confirm\w*|rechaz\w*|descart\w*|elimin\w*|borr\w*|dej\w*)\b/.test(normalizedText)) {
    if (/\b(mostrar|muestra\w*|ver|veo|ensena\w*|lista\w*|dame|damelo\w*|pasa\w*|cuales|cuantos|cuantas|revisar|revisa\w*)\b[\s\S]*\bpendient/.test(normalizedText)) return true;
    if (/\btengo\b[\s\S]*\bpendient/.test(normalizedText)) return true;
    // Mensaje corto que es básicamente "pendientes" / "mis pendientes".
    if (/^(y |ok |oye )?(los |mis |las )?(movimientos |gastos )?pendientes?[?!. ]*$/.test(normalizedText.trim())) return true;
  }
  return false;
}

// Frases que, dentro de un pedido de resumen, indican que es sobre INGRESOS
// en vez de gastos (ver detectSummaryType) — se definen antes que
// SUMMARY_INTENT_PHRASES porque también se suman ahí, para que
// detectSummaryIntent las reconozca como intención de resumen.
const INCOME_SUMMARY_PHRASES = [
  "ingresos de", "cuanto ingrese", "cuanto he ingresado", "cuanto recibi",
  "cuanto me deposito", "cuanto me depositaron", "total de ingresos", "total ingresado",
];

/** ¿El resumen pedido es sobre ingresos, o (por defecto, igual que antes) sobre gastos? */
function detectSummaryType(normalizedText: string): "EXPENSE" | "INCOME" {
  return INCOME_SUMMARY_PHRASES.some((phrase) => normalizedText.includes(phrase)) ? "INCOME" : "EXPENSE";
}

// Frases que piden un resumen/consulta de gastos (o ingresos, ver arriba),
// en vez de confirmar o rechazar un movimiento puntual — es una intención
// completamente distinta, se detecta antes que todo lo demás.
const SUMMARY_INTENT_PHRASES = [
  "resumen", "cuanto gaste", "cuanto he gastado", "cuanto llevo", "cuanto gasto", "cuanto voy",
  "cuanto llevo gastado", "cuanto va", "como voy", "gastos de", "resumen de", "total gastado", "cuanto se gasto",
  "desglose",
  ...INCOME_SUMMARY_PHRASES,
];

function detectSummaryIntent(normalizedText: string): boolean {
  return SUMMARY_INTENT_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

// Comando manual para pedir el reporte semanal (imagen) sin esperar al cron
// del domingo 8pm — se chequea antes que el resumen general (ver más abajo
// en handleIncomingMessage) porque comparte la palabra "resumen".
// Deliberadamente NO incluye "resumen de la semana"/"resumen de esta
// semana" — esas ya significan algo distinto y ya funcionan bien: el
// resumen de TEXTO existente (buildSummaryReply) para el rango "esta
// semana" (extractSummaryDateRange ya reconoce "semana" como palabra
// suelta). Solo "semanal" como adjetivo pegado a "resumen"/"reporte" pide
// específicamente la imagen nueva.
const WEEKLY_REPORT_INTENT_PHRASES = ["resumen semanal", "reporte semanal"];
function detectWeeklyReportIntent(normalizedText: string): boolean {
  return WEEKLY_REPORT_INTENT_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

/** "resumen de hoy por hora", "desglose por hora", "hora por hora" -> pedir el detalle cronológico en vez del desglose por categoría. */
function wantsHourlyBreakdown(normalizedText: string): boolean {
  return /\bpor hora\b/.test(normalizedText) || /\bhora por hora\b/.test(normalizedText);
}

// Nombres de mes en español (sin tilde, normalizeText ya las quita), con
// "setiembre" como variante coloquial peruana de "septiembre" — ambas
// apuntan al mismo índice de mes (8, 0-based).
const MONTH_NAME_TO_INDEX: Record<string, number> = {
  enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5,
  julio: 6, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11,
};
function currentMonthNameEs(): string {
  const names = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  return names[new Date().getMonth()];
}

/**
 * ¿El mensaje trae alguna referencia de fecha explícita para el resumen
 * ("hoy", "semana", "mes", "últimos N días", o el nombre de un mes)? Se usa
 * para distinguir un pedido de resumen CLARO ("resumen de esta semana") de
 * uno AMBIGUO ("resumen" a secas) — en el segundo caso no asumimos "hoy"
 * en silencio, se le pregunta al usuario qué período quiere (ver 0.2 en
 * handleIncomingMessage).
 */
function hasExplicitSummaryPeriod(normalizedText: string): boolean {
  if (/\bsemana\b/.test(normalizedText)) return true;
  if (/\bmes\b/.test(normalizedText)) return true;
  if (/ultimos?\s+\d+\s+dias?/.test(normalizedText)) return true;
  if (/\bhoy\b/.test(normalizedText) || /\bayer\b/.test(normalizedText) || /\banteayer\b/.test(normalizedText)) return true;
  if (Object.keys(MONTH_NAME_TO_INDEX).some((name) => new RegExp(`\\b${name}\\b`).test(normalizedText))) return true;
  return false;
}

/**
 * Igual que extractDateRange, pero además entiende "esta semana"/"este mes"/
 * "últimos N días"/el nombre de un mes puntual (rangos reales, no un solo
 * día) y, si no reconoce ninguna referencia de fecha, cae a "hoy" por
 * defecto — a diferencia de extractDateRange, que para identificar una
 * transacción puntual prefiere no asumir nada. `isMultiDay` decide si el
 * resumen usa el formato agrupado por día o el simple de una sola línea por
 * categoría.
 */
function extractSummaryDateRange(
  normalizedText: string
): { start: Date; end: Date; label: string; isMultiDay: boolean; isMonth?: boolean } {
  const now = limaNow();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (/\bsemana\b/.test(normalizedText)) {
    const diffToMonday = (now.getDay() + 6) % 7; // días transcurridos desde el lunes
    const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - diffToMonday);
    const end = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1);
    return { start, end, label: "esta semana", isMultiDay: true };
  }

  // Nombre de mes puntual ("octubre", "setiembre"...) — más específico que
  // la palabra suelta "mes", así que se chequea primero. Si el mes nombrado
  // es el actual, el rango va hasta hoy (no se puede resumir el futuro); si
  // es un mes anterior, se usa completo. Si el mes nombrado todavía no llega
  // este año, se asume que se refiere al año pasado.
  for (const [name, monthIndex] of Object.entries(MONTH_NAME_TO_INDEX)) {
    if (!new RegExp(`\\b${name}\\b`).test(normalizedText)) continue;
    const isCurrentMonth = monthIndex === now.getMonth();
    const year = monthIndex <= now.getMonth() ? now.getFullYear() : now.getFullYear() - 1;
    const start = new Date(year, monthIndex, 1);
    const end = isCurrentMonth && year === now.getFullYear()
      ? new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1)
      : new Date(year, monthIndex + 1, 1);
    const label = name === "setiembre" ? "septiembre" : name;
    return { start, end, label, isMultiDay: true, isMonth: true };
  }

  if (/\bmes\b/.test(normalizedText)) {
    const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);
    const end = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1);
    return { start, end, label: "este mes", isMultiDay: true, isMonth: true };
  }

  const lastNDaysMatch = normalizedText.match(/ultimos?\s+(\d+)\s+dias?/);
  if (lastNDaysMatch) {
    const n = Math.max(1, parseInt(lastNDaysMatch[1], 10));
    const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - (n - 1));
    const end = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1);
    return { start, end, label: `últimos ${n} días`, isMultiDay: n > 1 };
  }

  const dayLabels: string[] = [];
  if (/\bhoy\b/.test(normalizedText)) dayLabels.push("hoy");
  if (/\bayer\b/.test(normalizedText)) dayLabels.push("ayer");
  if (/\banteayer\b/.test(normalizedText)) dayLabels.push("anteayer");

  const dayRange = extractDateRange(normalizedText);
  if (dayRange) {
    return { ...dayRange, label: dayLabels.join(" y "), isMultiDay: dayLabels.length > 1 };
  }

  return {
    start: todayStart,
    end: new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1),
    label: "hoy",
    isMultiDay: false,
  };
}

/** "¿Resumen de hoy, de esta semana o de [mes actual]?" — se usa cuando el pedido de resumen no trae ningún período explícito (ver 0.2). */
function buildSummaryPeriodPrompt(summaryType: "EXPENSE" | "INCOME"): string {
  const noun = summaryType === "INCOME" ? "ingresos" : "gastos";
  const month = capitalize(currentMonthNameEs());
  return (
    `¿De qué período quieres el resumen de tus ${noun}? 📅\n\n` +
    `• *Hoy*\n` +
    `• *Esta semana*\n` +
    `• *${month}* (el mes completo)`
  );
}

/**
 * WhatsApp limita cada mensaje de texto a 4096 caracteres: si el texto es más
 * largo se parte en varios mensajes, cortando siempre en un salto de línea.
 */
async function sendLongTextMessage(to: string, body: string, maxLength = 3800): Promise<void> {
  if (body.length <= maxLength) {
    await sendTextMessage(to, body);
    return;
  }
  const chunks: string[] = [];
  let current = "";
  for (const line of body.split("\n")) {
    if (current && current.length + line.length + 1 > maxLength) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  for (const chunk of chunks) await sendTextMessage(to, chunk);
}

/**
 * Arma el resumen de movimientos CONFIRMED de un usuario para el rango de
 * fechas que se detecte en el mensaje (por defecto, hoy) — de gastos, o de
 * ingresos si el mensaje lo pide explícitamente (ver detectSummaryType),
 * salvo que se le pase `summaryTypeOverride` (se usa cuando el tipo ya se
 * detectó de un mensaje anterior — ver el seguimiento "awaiting_summary_period"
 * — y el mensaje actual, que solo trae el período, ya no lo menciona).
 * Para un solo día usa el desglose simple por categoría; para 2+ días, el
 * formato agrupado por día (con total del período, el más grande, y
 * desglose por categoría al cierre) — salvo que se haya pedido
 * explícitamente el detalle por hora.
 */
async function buildSummaryReply(
  userId: string,
  normalizedText: string,
  userName: string,
  summaryTypeOverride?: "EXPENSE" | "INCOME"
): Promise<string> {
  const { start, end, label, isMultiDay, isMonth } = extractSummaryDateRange(normalizedText);
  const summaryType = summaryTypeOverride ?? detectSummaryType(normalizedText);
  const typeLabel = summaryType === "INCOME" ? "ingresos" : "gastos";

  // Ventana ampliada +5 h porque los movimientos manuales guardan el instante real
  // (Lima = UTC-5); luego se filtra por hora de pared de Lima, según el origen.
  const candidates = await prisma.transaction.findMany({
    where: {
      userId,
      status: { in: [...COUNTED_STATUSES] },
      deletedAt: null,
      type: summaryType,
      occurredAt: { gte: start, lt: new Date(end.getTime() + LIMA_OFFSET_MS) },
    },
    include: { category: true },
  });
  const transactions = candidates.filter((t) => {
    const w = limaWallTime(t).getTime();
    return w >= start.getTime() && w < end.getTime();
  });

  if (transactions.length === 0) {
    return `No tienes ${typeLabel} confirmados registrados para ${label}.`;
  }

  if (wantsHourlyBreakdown(normalizedText)) {
    return buildHourlySummaryReply(transactions, label);
  }

  if (isMonth) {
    return buildMonthlySummaryReply(userId, summaryType, transactions, start, end, userName);
  }

  if (isMultiDay) {
    return buildDailyGroupedSummaryReply(transactions, label, userName);
  }

  const totalsByCurrency = new Map<string, number>();
  for (const t of transactions) {
    totalsByCurrency.set(t.currency, (totalsByCurrency.get(t.currency) ?? 0) + Number(t.amount));
  }
  const showPercentages = totalsByCurrency.size === 1;
  const grandTotal = showPercentages ? [...totalsByCurrency.values()][0] : 0;

  const byCategory = new Map<string, { name: string; icon: string; currency: string; amount: number; count: number }>();
  for (const t of transactions) {
    const key = `${t.categoryId ?? "sin-categoria"}|${t.currency}`;
    const name = t.category?.name ?? "Sin categoría";
    const icon = t.category ? CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON : "❔";
    const entry = byCategory.get(key) ?? { name, icon, currency: t.currency, amount: 0, count: 0 };
    entry.amount += Number(t.amount);
    entry.count += 1;
    byCategory.set(key, entry);
  }
  const sorted = [...byCategory.values()].sort((a, b) => b.amount - a.amount);

  const totalLine = [...totalsByCurrency.entries()].map(([currency, amount]) => `${currency} ${fmtNum(amount)}`).join(" + ");

  const lines = [
    `📊 *Resumen — ${label}*`,
    "",
    `💰 *Total:* ${totalLine} (${transactions.length} movimiento${transactions.length === 1 ? "" : "s"})`,
    "",
  ];

  sorted.forEach((c) => {
    const detail = showPercentages
      ? `${Math.round((c.amount / grandTotal) * 100)}%`
      : `${c.count} mov.`;
    lines.push(`${c.icon} ${c.name}: ${c.currency} ${fmtNum(c.amount)} (${detail})`);
  });

  return lines.join("\n");
}

const MONTH_FULL_NAMES_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/**
 * Resumen COMPACTO para períodos de un mes (nombre de mes o "este mes"):
 * un mes puede tener decenas de movimientos y el formato por día excede el
 * límite de ~4096 caracteres de WhatsApp, así que acá se muestra solo el
 * total, la comparación contra el mes anterior (mismo tramo), el desglose
 * por semana (lunes–domingo, recortado a los límites del mes) y por
 * categoría (con %), el movimiento más grande y el día más caro. Su
 * longitud casi no depende de cuántos movimientos haya.
 */
async function buildMonthlySummaryReply(
  userId: string,
  summaryType: "EXPENSE" | "INCOME",
  transactions: PendingTransaction[],
  start: Date,
  end: Date,
  userName: string
): Promise<string> {
  const year = start.getFullYear();
  const month = start.getMonth();
  const monthName = capitalize(MONTH_FULL_NAMES_ES[month]);
  const typeWord = summaryType === "INCOME" ? "ingresos" : "gastos";
  const lastIncl = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1);
  const monthEnd = new Date(year, month + 1, 1);
  const isPartial = end.getTime() < monthEnd.getTime();

  const currencies = new Set(transactions.map((t) => t.currency));
  const singleCurrency = currencies.size === 1;
  const totalLine = formatTotalsByCurrency(transactions.map((t) => ({ currency: t.currency, amount: Number(t.amount) })));
  const n = transactions.length;

  const lines: string[] = [
    `📒 *Resumen de ${typeWord} de ${monthName}${isPartial ? ` (1–${lastIncl.getDate()})` : ""}*, ${userName}`,
    "",
    `💰 *Total:* ${totalLine} (${n} movimiento${n === 1 ? "" : "s"})`,
  ];

  // Comparación contra el mes anterior, en el mismo tramo de días (si hoy es
  // 15, se compara contra el 1–15 del mes pasado, no contra el mes completo).
  if (singleCurrency) {
    const currency = [...currencies][0];
    const daysSpan = Math.round((end.getTime() - start.getTime()) / 86_400_000);
    const prevStart = new Date(year, month - 1, 1);
    const prevMonthEnd = new Date(year, month, 1);
    const prevEndCandidate = new Date(year, month - 1, 1 + daysSpan);
    const prevEnd = prevEndCandidate.getTime() < prevMonthEnd.getTime() ? prevEndCandidate : prevMonthEnd;
    const agg = await prisma.transaction.aggregate({
      where: {
        userId,
        status: { in: [...COUNTED_STATUSES] },
        deletedAt: null,
        type: summaryType,
        currency,
        occurredAt: { gte: prevStart, lt: prevEnd },
      },
      _sum: { amount: true },
    });
    const prevTotal = Number(agg._sum.amount ?? 0);
    const currentTotal = transactions.reduce((acc, t) => acc + Number(t.amount), 0);
    if (prevTotal > 0) {
      const pct = Math.round(((currentTotal - prevTotal) / prevTotal) * 100);
      const arrow = pct > 0 ? "📈" : pct < 0 ? "📉" : "➖";
      const sign = pct > 0 ? "+" : "";
      const prevName = MONTH_FULL_NAMES_ES[(month + 11) % 12];
      lines.push(`${arrow} *Vs. ${prevName}${isPartial ? " (mismo tramo)" : ""}:* ${sign}${pct}% (${currency} ${fmtNum(prevTotal)})`);
    }
  }

  // Semanas (lunes–domingo) recortadas a los límites del rango.
  const weeks: { from: Date; to: Date; items: PendingTransaction[] }[] = [];
  let cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  while (cursor.getTime() <= lastIncl.getTime()) {
    const daysToSunday = (7 - cursor.getDay()) % 7;
    let to = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + daysToSunday);
    if (to.getTime() > lastIncl.getTime()) to = lastIncl;
    weeks.push({ from: cursor, to, items: [] });
    cursor = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
  }
  for (const t of transactions) {
    const day = new Date(t.occurredAt.getFullYear(), t.occurredAt.getMonth(), t.occurredAt.getDate()).getTime();
    const week = weeks.find((w) => day >= w.from.getTime() && day <= w.to.getTime());
    if (week) week.items.push(t);
  }
  lines.push("", "📅 *Por semana*");
  weeks.forEach((w, i) => {
    const range =
      w.from.getDate() === w.to.getDate()
        ? `${w.from.getDate()} ${MONTH_NAMES_ES[w.to.getMonth()]}`
        : `${w.from.getDate()}–${w.to.getDate()} ${MONTH_NAMES_ES[w.to.getMonth()]}`;
    const total = w.items.length
      ? formatTotalsByCurrency(w.items.map((t) => ({ currency: t.currency, amount: Number(t.amount) })))
      : "sin movimientos";
    lines.push(` · Sem ${i + 1} (${range}): ${total}`);
  });

  // Categorías (máx. 8; el resto se agrupa en "Otros").
  const byCategory = new Map<string, { name: string; icon: string; currency: string; amount: number }>();
  for (const t of transactions) {
    const key = `${t.categoryId ?? "sin-categoria"}|${t.currency}`;
    const name = t.category?.name ?? "Sin categoría";
    const icon = t.category ? CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON : "❔";
    const entry = byCategory.get(key) ?? { name, icon, currency: t.currency, amount: 0 };
    entry.amount += Number(t.amount);
    byCategory.set(key, entry);
  }
  const sortedCategories = [...byCategory.values()].sort((a, b) => b.amount - a.amount);
  const MAX_CATEGORIES = 8;
  const shown = sortedCategories.slice(0, MAX_CATEGORIES);
  const rest = sortedCategories.slice(MAX_CATEGORIES);
  const grandTotal = transactions.reduce((acc, t) => acc + Number(t.amount), 0);
  lines.push("", "🗂️ *Por categoría*");
  const pctOf = (amount: number) => (singleCurrency && grandTotal > 0 ? ` (${Math.round((amount / grandTotal) * 100)}%)` : "");
  shown.forEach((c) => lines.push(` ${c.icon} ${c.name}: ${c.currency} ${fmtNum(c.amount)}${pctOf(c.amount)}`));
  if (rest.length > 0) {
    const restTotal = formatTotalsByCurrency(rest.map((c) => ({ currency: c.currency, amount: c.amount })));
    const restAmount = rest.reduce((acc, c) => acc + c.amount, 0);
    lines.push(` 📦 Otros (${rest.length}): ${restTotal}${pctOf(restAmount)}`);
  }

  // Movimiento más grande y día más caro.
  const biggest = [...transactions].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  const biggestWho = biggest.merchant || biggest.description || "el movimiento";
  lines.push("", `🏆 *El más grande:* ${formatAmount(biggest)} en ${biggestWho}`);
  if (singleCurrency) {
    const byDay = new Map<number, { date: Date; amount: number }>();
    for (const t of transactions) {
      const d = new Date(t.occurredAt.getFullYear(), t.occurredAt.getMonth(), t.occurredAt.getDate());
      const entry = byDay.get(d.getTime()) ?? { date: d, amount: 0 };
      entry.amount += Number(t.amount);
      byDay.set(d.getTime(), entry);
    }
    const topDay = [...byDay.values()].sort((a, b) => b.amount - a.amount)[0];
    lines.push(
      `📆 *Día más ${summaryType === "INCOME" ? "alto" : "caro"}:* ${DAY_NAMES_ES[topDay.date.getDay()].slice(0, 3)} ${topDay.date.getDate()} ${MONTH_NAMES_ES[topDay.date.getMonth()]}, ${[...currencies][0]} ${fmtNum(topDay.amount)}`
    );
  }

  lines.push("", "_Para ver el detalle día por día, pídeme el resumen de hoy o de esta semana._");

  return lines.join("\n");
}

/**
 * Variante cronológica del resumen ("resumen de hoy por hora"): un
 * movimiento por línea con su hora, en vez de agrupar por categoría.
 * Usa occurredAt (no createdAt) porque es el campo que trae la hora real
 * del movimiento cuando el correo la traía — createdAt es solo cuándo
 * nuestro proceso lo sincronizó, que puede ser horas o días después.
 */
function buildHourlySummaryReply(transactions: PendingTransaction[], label: string): string {
  const sorted = [...transactions].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

  const totalsByCurrency = new Map<string, number>();
  for (const t of transactions) {
    totalsByCurrency.set(t.currency, (totalsByCurrency.get(t.currency) ?? 0) + Number(t.amount));
  }
  const totalLine = [...totalsByCurrency.entries()].map(([currency, amount]) => `${currency} ${fmtNum(amount)}`).join(" + ");

  const lines = [`📊 *Resumen — ${label}* (por hora)`, ""];
  sorted.forEach((t) => {
    const hh = String(t.occurredAt.getHours()).padStart(2, "0");
    const mm = String(t.occurredAt.getMinutes()).padStart(2, "0");
    const who = t.merchant || t.description || "Movimiento";
    lines.push(`🕐 ${hh}:${mm} · ${who} · ${formatAmount(t)}`);
  });
  lines.push("", `💰 *Total:* ${totalLine} (${transactions.length} movimiento${transactions.length === 1 ? "" : "s"})`);

  return lines.join("\n");
}

/**
 * Resumen agrupado por día (más reciente primero) para rangos de 2+ días.
 * Dentro de cada día, los movimientos van en orden cronológico con hora,
 * monto, comercio y el emoji de su categoría (sin texto de categoría entre
 * paréntesis, para que sea más escaneable en una pantalla de celular).
 * Cierra con el total del período, el gasto más grande, el desglose por
 * categoría, y una nota si algún gasto se confirmó días después de ocurrir.
 */
function buildDailyGroupedSummaryReply(transactions: PendingTransaction[], label: string, userName: string): string {
  const dayMap = new Map<number, { dayStart: Date; items: PendingTransaction[] }>();
  for (const t of transactions) {
    const d = t.occurredAt;
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const key = dayStart.getTime();
    const entry = dayMap.get(key) ?? { dayStart, items: [] };
    entry.items.push(t);
    dayMap.set(key, entry);
  }
  const days = [...dayMap.values()].sort((a, b) => b.dayStart.getTime() - a.dayStart.getTime());

  const lines: string[] = [`📒 Aquí tienes tu resumen, ${userName}`, ""];

  days.forEach((day) => {
    const dayItems = [...day.items].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const dayName = capitalize(DAY_NAMES_ES[day.dayStart.getDay()]);
    const dayTotal = formatTotalsByCurrency(dayItems.map((t) => ({ currency: t.currency, amount: Number(t.amount) })));

    lines.push(`*${dayName} ${formatShortDate(day.dayStart)}* — ${dayItems.length} mov. · ${dayTotal}`);
    dayItems.forEach((t) => {
      const hh = String(t.occurredAt.getHours()).padStart(2, "0");
      const mm = String(t.occurredAt.getMinutes()).padStart(2, "0");
      const who = t.merchant || t.description || "Movimiento";
      const icon = t.category ? CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON : "❔";
      lines.push(`  ${hh}:${mm} · ${formatAmount(t)} · ${who} ${icon}`);
    });
    lines.push("");
  });

  const grandTotalLine = formatTotalsByCurrency(transactions.map((t) => ({ currency: t.currency, amount: Number(t.amount) })));
  const biggest = [...transactions].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  const biggestWho = biggest.merchant || biggest.description || "el movimiento";

  lines.push(`💰 *Total del período:* ${grandTotalLine} (${transactions.length} movimiento${transactions.length === 1 ? "" : "s"})`);
  lines.push(`💸 *El más grande:* ${formatAmount(biggest)} en ${biggestWho}`);

  const byCategory = new Map<string, { name: string; icon: string; currency: string; amount: number }>();
  for (const t of transactions) {
    const key = `${t.categoryId ?? "sin-categoria"}|${t.currency}`;
    const name = t.category?.name ?? "Sin categoría";
    const icon = t.category ? CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON : "❔";
    const entry = byCategory.get(key) ?? { name, icon, currency: t.currency, amount: 0 };
    entry.amount += Number(t.amount);
    byCategory.set(key, entry);
  }
  const sortedCategories = [...byCategory.values()].sort((a, b) => b.amount - a.amount);
  lines.push("", "*Por categoría:*");
  sortedCategories.forEach((c) => {
    lines.push(`${c.icon} ${c.name}: ${c.currency} ${fmtNum(c.amount)}`);
  });

  const lateConfirmed = transactions.filter((t) => t.confirmedAt && !sameCalendarDay(t.confirmedAt, t.occurredAt));
  if (lateConfirmed.length > 0) {
    const n = lateConfirmed.length;
    lines.push(
      "",
      `_Nota: ${n} movimiento${n === 1 ? "" : "s"} se confirm${n === 1 ? "ó" : "aron"} varios días después de haber ocurrido._`
    );
  }

  return lines.join("\n");
}

/**
 * Busca, entre TODAS las transacciones de un usuario con el `status` dado
 * (sin límite de fecha), las que coinciden con las pistas extraídas del
 * mensaje. El monto es el filtro más confiable (tolerancia ±0.01); el
 * nombre y la fecha son filtros adicionales, todos combinados con AND.
 * Si no se extrajo ninguna pista útil (ni monto ni nombre), no busca nada.
 * `status` es parametrizable para reusar la misma búsqueda tanto para
 * identificar un PENDING_CONFIRMATION (confirmar/rechazar) como para
 * encontrar un CONFIRMED que el usuario quiere eliminar. Por defecto
 * excluye los eliminados (deletedAt no nulo); `onlyDeleted` invierte
 * eso para buscar específicamente entre los ya eliminados (restaurar).
 */
async function findTransactionsByDetails(
  userId: string,
  query: DetailQuery,
  status: "PENDING_CONFIRMATION" | "CONFIRMED",
  options: { onlyDeleted?: boolean } = {}
): Promise<PendingTransaction[]> {
  if (query.amount === undefined && query.nameCandidates.length === 0) return [];

  const candidates = await prisma.transaction.findMany({
    where: {
      userId,
      status,
      deletedAt: options.onlyDeleted ? { not: null } : null,
      ...(query.dateRange ? { occurredAt: { gte: query.dateRange.start, lt: query.dateRange.end } } : {}),
    },
    include: { category: true },
  });

  return candidates.filter((t) => {
    if (query.amount !== undefined && Math.abs(Number(t.amount) - query.amount) > 0.01) {
      return false;
    }
    if (query.nameCandidates.length > 0) {
      const haystack = `${t.merchant ?? ""} ${t.description ?? ""}`;
      if (!textContainsAllWords(haystack, query.nameCandidates)) return false;
    }
    return true;
  });
}

function buildDisambiguationMessage(candidates: PendingTransaction[]): string {
  const lines = ["Encontré más de un movimiento que podría ser ese. ¿Cuál es? Responde con el número:", ""];
  candidates.forEach((t, i) => {
    const who = t.merchant || t.description || "Movimiento";
    lines.push(`${i + 1}. ${who} — ${formatAmount(t)} (${formatTxnDate(t)})`);
  });
  return lines.join("\n");
}

function buildConfirmPrompt(t: PendingTransaction): string {
  const who = t.merchant || t.description || "el movimiento";
  return `Encontré esta transacción: ${formatAmount(t)} en ${who} (${formatTxnDate(t)}). ¿La confirmamos? Responde *Sí* o *No*.`;
}

const WEB_YES_NO = [
  { id: "web_yes", title: "✅ Sí, eliminar" },
  { id: "web_no", title: "Cancelar" },
];

/** Eliminar un movimiento ya CONFIRMED es irreversible: siempre se pide esta confirmación explícita antes de borrar. */
function buildDeleteConfirmPrompt(t: PendingTransaction): string {
  queueWebButtons(WEB_YES_NO);
  const who = t.merchant || t.description || "el movimiento";
  const kind = t.type === "INCOME" ? "ingreso" : "gasto";
  return (
    `⚠️ ¿Confirmas que quieres *eliminar* este ${kind} ya registrado? ` +
    `${formatAmount(t)} en ${who} (${formatTxnDate(t)}). Responde *Sí* para eliminarlo.`
  );
}

/** Swipe-reply a la notificación de un gasto que ya está CONFIRMED, sin intención clara en el texto. */
function buildAlreadyConfirmedPrompt(t: PendingTransaction): string {
  queueWebButtons(WEB_YES_NO);
  const who = t.merchant || t.description || "el movimiento";
  return (
    `Este movimiento ya está *confirmado*: ${formatAmount(t)} en ${who} (${formatTxnDate(t)}). ` +
    `¿Quieres eliminarlo? Responde *Sí* para eliminarlo.`
  );
}

/** Swipe-reply a la notificación de un gasto que fue REJECTED, sin intención clara en el texto. */
function buildAlreadyRejectedPrompt(t: PendingTransaction): string {
  const who = t.merchant || t.description || "el movimiento";
  return (
    `Este movimiento fue *descartado* anteriormente: ${formatAmount(t)} en ${who} (${formatTxnDate(t)}). ` +
    `¿Quieres anotarlo ahora? Responde *Sí* para registrarlo.`
  );
}

/** Swipe-reply (o identificación por detalles) a un gasto CONFIRMED que ya está eliminado (soft-delete), sin intención clara. */
function buildRestorePrompt(t: PendingTransaction): string {
  const who = t.merchant || t.description || "el movimiento";
  return (
    `Este movimiento fue *eliminado* anteriormente: ${formatAmount(t)} en ${who} (${formatTxnDate(t)}). ` +
    `¿Quieres restaurarlo? Responde *Sí* para restaurarlo.`
  );
}

interface ResolvedIntent {
  action: "confirm" | "reject" | "delete" | "restore" | "recategorize";
  category?: { id: string; name: string };
}

/**
 * Estado de "esperando una respuesta puntual del usuario para una
 * transacción ya identificada", en memoria por proceso: puede ser una
 * desambiguación real (varias transacciones candidatas, se espera un
 * número) o una confirmación explícita pendiente (una sola transacción,
 * se espera sí/no porque el mensaje original no dejó clara la intención).
 * `intent` es la acción ya decidida por el mensaje que generó el estado
 * (null si todavía no se sabe qué hacer). Diseño: es una interacción de
 * segundos, no hace falta persistirla en la DB — si el proceso se reinicia
 * justo en el medio, el usuario simplemente vuelve a intentar.
 */
/**
 * Map en memoria con el canal (web / WhatsApp) incorporado a la llave: el estado
 * pendiente de una conversación en WhatsApp ("¿a cuál de estos?", "¿gasto o
 * traspaso?") nunca se mezcla con el del chat web. Misma API que Map<string, T>
 * usando el id del usuario, así los puntos de uso no cambian.
 */
class ChannelMap<T> {
  private readonly m = new Map<string, T>();
  private k(userId: string) {
    return (isWebChannel() ? "web:" : "wa:") + userId;
  }
  get(userId: string) {
    return this.m.get(this.k(userId));
  }
  set(userId: string, value: T) {
    this.m.set(this.k(userId), value);
    return this;
  }
  delete(userId: string) {
    return this.m.delete(this.k(userId));
  }
}

interface DisambiguationState {
  transactionIds: string[];
  intent: ResolvedIntent | null;
  createdAt: number;
}
const DISAMBIGUATION_TTL_MS = 10 * 60 * 1000;
const disambiguationByUserId = new ChannelMap<DisambiguationState>();

/**
 * Datos ya extraídos de una captura de transferencia (Fase 4), esperando
 * que el usuario diga si es GASTO/TRASPASO/INGRESO — se pregunta siempre
 * con botones porque una captura de transferencia es ambigua por
 * naturaleza (puede ser a un tercero o entre cuentas propias). Mismo
 * mecanismo de Map en memoria + TTL que disambiguationByUserId, en un Map
 * aparte porque la forma de los datos no tiene nada que ver.
 */
interface PendingImageClassification {
  amount: number;
  currency: string;
  recipient?: string;
  bankOrWallet?: string;
  fee?: number;
  occurredAt: Date;
  operationNumber?: string;
  suggestedCategory?: string;
  createdAt: number;
  /** id del mensaje con botones que se le mandó al usuario (para ligar su respuesta a ESTA captura). */
  messageId?: string;
}
const PENDING_IMAGE_TTL_MS = 10 * 60 * 1000;
// Una COLA por usuario: si manda varias capturas seguidas, cada una espera su propia respuesta
// (antes había un solo espacio y la segunda captura pisaba a la primera).
const pendingImageByUserId = new ChannelMap<PendingImageClassification[]>();

/**
 * Contexto de una conversación de seguimiento que NO es una desambiguación
 * de transacción puntual (ver disambiguationByUserId arriba): una consulta
 * de gastos por comercio que puede seguir con "muéstralos todos" o "¿en qué
 * categoría están?", o la pregunta de si aplicar una regla nueva también a
 * movimientos ya existentes. Mismo mecanismo (Map en memoria por proceso,
 * TTL, se consume siempre al leer) que la desambiguación, pero con otra
 * forma de datos — por eso va en un Map separado en vez de forzarlo dentro
 * de DisambiguationState.
 */
interface MerchantQueryFollowUp {
  type: "merchant_query";
  merchant: string;
  transactionIds: string[]; // TODOS los que coinciden, orden desc por fecha
  shownCount: number; // cuántos ya se mostraron en el mensaje inicial
}
interface RetroactiveRuleFollowUp {
  type: "retroactive_rule";
  categoryId: string;
  categoryName: string;
  transactionIds: string[]; // transacciones existentes que coinciden con el criterio de la regla
}
interface PendingReviewFollowUp {
  type: "pending_review";
  transactionIds: string[]; // TODAS las PENDING_CONFIRMATION al momento de la consulta, orden desc por fecha
  shownCount: number; // cuántas de transactionIds ya se mostraron (paginación de a PENDING_SUMMARY_DISPLAY_LIMIT)
}
interface CategoryQueryFollowUp {
  type: "category_query";
  categoryName: string;
  transactionIds: string[]; // TODOS los CONFIRMED de esa categoría en el período consultado, orden desc por fecha
}
/**
 * Se preguntó "¿resumen de hoy, de la semana o del mes?" porque el pedido
 * original no traía ningún período explícito (ver hasExplicitSummaryPeriod).
 * Se recuerda el tipo (gasto/ingreso) detectado en ese mensaje original,
 * porque la respuesta del usuario ("semana", "octubre"...) normalmente ya
 * no repite esa palabra y detectSummaryType no tendría de dónde sacarla.
 */
interface AwaitingSummaryPeriodFollowUp {
  type: "awaiting_summary_period";
  summaryType: "EXPENSE" | "INCOME";
}
type FollowUpContext =
  | MerchantQueryFollowUp
  | RetroactiveRuleFollowUp
  | PendingReviewFollowUp
  | CategoryQueryFollowUp
  | AwaitingSummaryPeriodFollowUp;
interface FollowUpState {
  context: FollowUpContext;
  createdAt: number;
}
const FOLLOWUP_TTL_MS = 10 * 60 * 1000;
const followUpByUserId = new ChannelMap<FollowUpState>();

/**
 * El número que manda Meta en `message.from` viene sin "+" (ej. "51987654321"),
 * pero guardamos phoneNumber en formato E.164 ("+51987654321"). Probamos ambas
 * formas para no depender de cuál se haya usado al registrar al usuario.
 */
async function findUserByWhatsappNumber(from: string) {
  // Chat web de un usuario sin celular vinculado (plan Gratis): se identifica con "web:<userId>".
  // Se le pone ese identificador como phoneNumber en memoria para que todo el flujo del bot (que
  // se apoya en el número) funcione igual; en el canal web las respuestas se devuelven al navegador.
  if (from.startsWith("web:")) {
    const u = await prisma.user.findUnique({ where: { id: from.slice(4) } });
    return u && !u.phoneNumber ? { ...u, phoneNumber: from } : u;
  }
  const withPlus = from.startsWith("+") ? from : `+${from}`;
  const withoutPlus = from.startsWith("+") ? from.slice(1) : from;
  return prisma.user.findFirst({
    where: { OR: [{ phoneNumber: withPlus }, { phoneNumber: withoutPlus }] },
  });
}

/**
 * Busca, dentro del texto ya normalizado, algún alias que coincida con una
 * de las categorías reales del usuario (o el propio nombre de la categoría).
 * Devuelve la primera coincidencia, o null si no hay ninguna clara.
 */
function resolveCategoryFromText(
  normalizedText: string,
  categories: { id: string; name: string }[]
): { id: string; name: string } | null {
  for (const category of categories) {
    const candidates = [normalizeText(category.name), ...(CATEGORY_ALIASES[category.name] ?? [])];
    if (candidates.some((alias) => alias.length > 2 && normalizedText.includes(alias))) {
      return category;
    }
  }
  return null;
}

async function getCategories(userId: string, kind?: "EXPENSE" | "INCOME"): Promise<{ id: string; name: string }[]> {
  return prisma.category.findMany({
    where: { userId, isArchived: false, ...(kind ? { kind } : {}) },
    select: { id: true, name: true },
  });
}

/* =========================================================
   CREAR CATEGORÍAS DESDE EL CHAT (WhatsApp y chat web)
   - "crea la categoría Mascotas"  -> la crea (con aviso si ya existe o se parece a otra).
   - "guárdalo en Mascotas" cuando no existe -> ofrece crearla (o usar una parecida) y lo guarda ahí.
   ========================================================= */
const BUTTON_ID_CAT_USE = "cat_use";
const BUTTON_ID_CAT_NEW = "cat_new";
const BUTTON_ID_CAT_NO = "cat_no";
const NEW_CATEGORY_ICON = "🏷️";
const NEW_CATEGORY_COLOR = "#E53935"; // mismo rojo por defecto que el dashboard (routes/categories.ts)

interface PendingCategoryCreate {
  name: string;
  similar?: { id: string; name: string };
  txnId?: string;
  createdAt: number;
}
const PENDING_CATEGORY_TTL_MS = 10 * 60 * 1000;
const pendingCategoryByUserId = new ChannelMap<PendingCategoryCreate>();

const CATEGORY_NAME_RESERVED = new Set(["si", "no", "s", "n", "otra", "otro", "categoria", "nueva", "nada", "eso", "esto", "ese", "esa", "ultimo", "ultima"]);

/** Limpia el nombre pedido: sin comillas ni puntuación final, espacios simples, primera letra en mayúscula. null si no sirve. */
function cleanCategoryName(raw: string): string | null {
  let n = raw.replace(/["“”«»'`]/g, " ").replace(/[.!?¡¿,;:]+$/g, "").replace(/\s+/g, " ").trim();
  n = n.replace(/\s+(por favor|porfa|gracias)$/i, "").trim();
  if (n.length < 2 || n.length > 50) return null;
  if (n.split(" ").length > 5) return null;
  if (CATEGORY_NAME_RESERVED.has(normalizeText(n))) return null;
  return n.charAt(0).toUpperCase() + n.slice(1);
}

/** "crea la categoría Mascotas" / "agrega una nueva categoría llamada Mascotas" / "nueva categoría: Mascotas" */
function extractNewCategoryName(text: string): string | null {
  const m = text
    .trim()
    .match(
      /^(?:por favor\s*,?\s*)?(?:(?:crea(?:r|me|la)?|agrega(?:r|me)?|a[ñn]ade|a[ñn]adir|registra(?:r)?)\s+(?:una\s+|la\s+)?(?:nueva\s+)?|nueva\s+)categor[ií]a\b\s*(?:llamada|que se llame|de nombre|:|-)?\s*(.+)$/i
    );
  return m ? cleanCategoryName(m[1]) : null;
}

/** "guárdalo en Mascotas" / "anótalo en la categoría Mascotas" / "cámbialo a Mascotas" -> "Mascotas" */
function extractRequestedCategoryName(text: string): string | null {
  const m = text
    .trim()
    .match(
      /\b(?:gu[aá]rd(?:a|alo|ala|ar)|an[oó]t(?:a|alo|ala|ar)|p[oó]nl[oa]|p[aá]sal[oa]|c[aá]mbial[oa]|reg[ií]strala|reg[ií]stralo|clasif[ií]cal[oa]|m[uú][eé]vel[oa]|ponlo|ponla)\s+(?:en|a|como|bajo)\s+(?:la\s+)?(?:categor[ií]a\s+)?(.+)$/i
    );
  return m ? cleanCategoryName(m[1]) : null;
}

function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

function singularizeWord(s: string): string {
  return s.replace(/(es|s)$/, "");
}

/**
 * ¿El nombre pedido ya existe o se parece a una categoría? "exact" = mismo nombre (sin mayúsculas ni acentos);
 * "similar" = singular/plural, una letra de diferencia, uno contiene al otro, o es un alias de una categoría
 * (ej. "comida" -> Alimentación). Incluye las archivadas solo para detectar el nombre exacto.
 */
async function findSimilarCategory(
  userId: string,
  name: string
): Promise<{ kind: "exact" | "similar"; category: { id: string; name: string; isArchived: boolean } } | null> {
  const all = await prisma.category.findMany({ where: { userId }, select: { id: true, name: true, isArchived: true } });
  const n = normalizeText(name);
  const exact = all.find((c) => normalizeText(c.name) === n);
  if (exact) return { kind: "exact", category: exact };

  const sn = singularizeWord(n);
  for (const c of all.filter((x) => !x.isArchived)) {
    const cn = normalizeText(c.name);
    const minLen = Math.min(cn.length, n.length);
    const maxDist = Math.max(cn.length, n.length) >= 8 ? 2 : 1;
    const aliases = (CATEGORY_ALIASES[c.name] ?? []).map((a) => normalizeText(a));
    if (
      singularizeWord(cn) === sn ||
      (minLen >= 4 && editDistance(cn, n) <= maxDist) ||
      (minLen >= 4 && (cn.includes(n) || n.includes(cn))) ||
      aliases.includes(n)
    ) {
      return { kind: "similar", category: c };
    }
  }
  return null;
}

/** Crea la categoría (o reactiva una archivada con ese nombre). El nombre es único por usuario. */
async function createCustomCategory(userId: string, name: string): Promise<{ id: string; name: string; reactivated: boolean }> {
  const all = await prisma.category.findMany({ where: { userId }, select: { id: true, name: true, isArchived: true } });
  const same = all.find((c) => normalizeText(c.name) === normalizeText(name));
  if (same) {
    if (same.isArchived) await prisma.category.update({ where: { id: same.id }, data: { isArchived: false } });
    return { id: same.id, name: same.name, reactivated: same.isArchived };
  }
  const created = await prisma.category.create({
    data: { userId, name, icon: NEW_CATEGORY_ICON, colorHex: NEW_CATEGORY_COLOR },
  });
  return { id: created.id, name: created.name, reactivated: false };
}

/** Respuesta a la pregunta de crear/usar categoría: "usar" la parecida, "crear" la nueva, o "no". null = otra cosa. */
function detectCategoryDecision(normalized: string, hasSimilar: boolean, hasTxn: boolean): "use" | "new" | "no" | null {
  if (/\bno crear\b/.test(normalized) || /^(no|n|cancelar|cancela|nada|dejalo|olvidalo)\b/.test(normalized)) return "no";
  if (normalized.includes("usar categoria existente") || (hasSimilar && /\b(usar|usa|existente)\b/.test(normalized))) return "use";
  if (normalized.includes("crear categoria nueva") || /\b(crear|crea|creala|crealo|igual)\b/.test(normalized)) return "new";
  if (/^(si|s|yes|dale|ok|okay|claro|listo|va)\b/.test(normalized)) return hasSimilar && hasTxn ? "use" : "new";
  return null;
}

/** Pregunta qué hacer con una categoría que no existe (o se parece a otra). */
async function askAboutNewCategory(userId: string, from: string, name: string, txnId?: string): Promise<void> {
  const found = await findSimilarCategory(userId, name);
  const similar = found && found.kind === "similar" ? found.category : undefined;
  pendingCategoryByUserId.set(userId, { name, similar, txnId, createdAt: Date.now() });

  if (similar && txnId) {
    await sendInteractiveButtons(from, `No tengo la categoría *${name}*, pero sí *${similar.name}*. ¿Lo guardo en *${similar.name}* o creo *${name}*?`, [
      { id: BUTTON_ID_CAT_USE, title: "✅ Usar existente" },
      { id: BUTTON_ID_CAT_NEW, title: "➕ Crear nueva" },
      { id: BUTTON_ID_CAT_NO, title: "❌ Cancelar" },
    ]);
  } else if (similar) {
    await sendInteractiveButtons(from, `Ya tienes *${similar.name}*, que se parece a *${name}*. ¿Creo *${name}* igual?`, [
      { id: BUTTON_ID_CAT_NEW, title: "➕ Crear igual" },
      { id: BUTTON_ID_CAT_NO, title: "❌ No" },
    ]);
  } else {
    const q = txnId ? `No tengo la categoría *${name}*. ¿La creo y lo guardo ahí?` : `¿Creo la categoría *${name}*?`;
    await sendInteractiveButtons(from, q, [
      { id: BUTTON_ID_CAT_NEW, title: "✅ Sí, crear" },
      { id: BUTTON_ID_CAT_NO, title: "❌ No" },
    ]);
  }
}

/** "crea la categoría X": crea directo si es nueva; avisa si ya existe; pregunta si se parece a otra. */
async function handleCreateCategoryRequest(userId: string, from: string, name: string): Promise<void> {
  const found = await findSimilarCategory(userId, name);
  if (found?.kind === "exact") {
    if (found.category.isArchived) {
      await createCustomCategory(userId, name);
      await sendTextMessage(from, `♻️ La categoría *${found.category.name}* ya existía archivada; la reactivé.`);
    } else {
      await sendTextMessage(from, `Ya tienes la categoría *${found.category.name}*. Dime "anótalo en ${found.category.name}" para usarla.`);
    }
    return;
  }
  if (found?.kind === "similar") {
    await askAboutNewCategory(userId, from, name);
    return;
  }
  const created = await createCustomCategory(userId, name);
  await sendTextMessage(
    from,
    `✅ Creé la categoría ${NEW_CATEGORY_ICON} *${created.name}*. Puedes cambiar su ícono y color en Configuración → Categorías. Dime "anótalo en ${created.name}" para usarla.`
  );
}

async function resolvePendingCategory(
  userId: string,
  from: string,
  petLabel: PetPersona | null,
  state: PendingCategoryCreate,
  decision: "use" | "new" | "no"
): Promise<void> {
  if (decision === "no") {
    await sendTextMessage(from, "Listo, no hice cambios. 👍");
    return;
  }
  let category: { id: string; name: string };
  let prefix = "";
  if (decision === "use" && state.similar) {
    category = state.similar;
  } else {
    const c = await createCustomCategory(userId, state.name);
    category = { id: c.id, name: c.name };
    prefix = c.reactivated ? `♻️ Reactivé la categoría *${c.name}*.\n` : `✅ Creé la categoría ${NEW_CATEGORY_ICON} *${c.name}*.\n`;
  }

  if (!state.txnId) {
    await sendTextMessage(from, `${prefix || `Listo, usaré *${category.name}*.`}`.trim());
    return;
  }
  const txn = await prisma.transaction.findFirst({ where: { id: state.txnId, userId }, include: { category: true } });
  if (!txn || txn.deletedAt) {
    await sendTextMessage(from, `${prefix}No encontré el movimiento para asignarle la categoría.`.trim());
    return;
  }
  if (prefix) await sendTextMessage(from, prefix.trim());
  if (txn.status === "PENDING_CONFIRMATION" || txn.status === "REJECTED") {
    const reply = await confirmTransaction(txn, userId, petLabel, category);
    await sendTextMessage(from, reply);
  } else {
    await recategorizeConfirmedTransaction(txn, userId, from, category);
  }
}

// Frases que indican que el usuario quiere crear una regla de
// categorización automática, no confirmar/rechazar/consultar algo puntual.
const CREATE_RULE_TRIGGER_PHRASES = [
  "siempre que", "cada vez que", "todo gasto", "todos los gastos", "todo movimiento",
  "cuando gaste en", "cuando el gasto sea", "gastos mayores", "gastos menores", "gastos iguales",
  "de ahora en adelante",
];

function detectCreateRuleIntent(normalizedText: string): boolean {
  return CREATE_RULE_TRIGGER_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

/**
 * "anotar/anota/registra/registrar/agregar" AL INICIO del mensaje +
 * "gasto(s)"/"ingreso(s)" -> crear una transacción manualmente. Se chequea
 * DESPUÉS de detectCreateRuleIntent (esa es más específica y gana en caso
 * de ambigüedad, ej. "todo gasto en X va a Y" no empieza con estos verbos
 * de todos modos).
 *
 * TAMBIÉN reconoce frases declarativas en primera persona ("gasté 15 soles
 * en el grifo", "pagué el internet", "me depositaron 50 soles") — así habla
 * la gente naturalmente, sobre todo por nota de voz (nadie dice "anotar
 * gasto de..." en voz alta). Se exige que el verbo esté cerca del INICIO del
 * mensaje (primeras ~4 palabras) para no disparar con un verbo mencionado
 * de pasada en medio de otra frase.
 *
 * Devuelve null si no matchea — nunca se adivina el tipo.
 */
/** Respuesta cuando el mensaje no encaja con nada (ni con un movimiento pendiente). */
const NOT_UNDERSTOOD_MESSAGE =
  "No te entendí 🤔. Escribe *ayuda* para ver lo que puedo hacer. " +
  "Si querías responder a un movimiento pendiente, dime su monto o el nombre del comercio.";

const MANUAL_EXPENSE_DECLARATIVE_VERBS = [
  "gaste", "pague", "compre", "consumi", "me cobraron", "me descontaron",
];
const MANUAL_INCOME_DECLARATIVE_VERBS = [
  "recibi", "me pagaron", "me depositaron", "me deposito", "me transfirieron", "me ingreso", "cobre",
];

const QUESTION_WORD_REGEX = /\b(?:cuanto|cuantos|cuanta|cuantas|cual|cuales|en que gaste|que gaste|que recibi)\b/;

function startsNear(normalizedText: string, phrase: string): boolean {
  const idx = normalizedText.indexOf(phrase);
  if (idx === -1) return false;
  // Permite hasta ~15 caracteres antes (ej. "oye gaste...", "pipo, pague...").
  return idx <= 15;
}

// Antes del verbo ("anotar", "registrar"...) se permite un "quiero"/
// "necesito"/etc. de cortesía, para reconocer frases como "quiero registrar
// un gasto" o "necesito anotar un ingreso" — no solo el verbo pelado al
// inicio del mensaje.
const MANUAL_TXN_LEAD_IN = "(?:quiero|quisiera|necesito|deseo|me gustaria|por favor|podrias|puedes)\\s+";
const MANUAL_TXN_VERB_REGEX = new RegExp(`^(?:${MANUAL_TXN_LEAD_IN})?(?:anotar|anota|registra|registrar|agregar)\\b`);

function detectManualTransactionIntent(normalizedText: string): { type: "EXPENSE" | "INCOME" } | null {
  if (MANUAL_TXN_VERB_REGEX.test(normalizedText)) {
    if (/\bgastos?\b/.test(normalizedText)) return { type: "EXPENSE" };
    if (/\bingresos?\b/.test(normalizedText)) return { type: "INCOME" };
    // "anota 5 soles de pan": verbo + monto sin decir "gasto" -> es un gasto.
    // Sin cifra ("anota en transporte") NO: puede ser la respuesta a una pendiente.
    if (/\d/.test(normalizedText)) return { type: "EXPENSE" };
    return null;
  }

  // "ingreso 500 de sueldo" / "gasto 20 taxi": el sustantivo pelado + monto al inicio, sin verbo.
  if (/^ingresos?\s+(?:de\s+)?(?:s\/\.?\s*)?\d/.test(normalizedText)) return { type: "INCOME" };
  if (/^gastos?\s+(?:de\s+)?(?:s\/\.?\s*)?\d/.test(normalizedText)) return { type: "EXPENSE" };

  // Una PREGUNTA ("cuánto gasté en comida", "cuánto recibí este mes") no es un movimiento nuevo:
  // la maneja la consulta por categoría/comercio o el resumen. Solo las frases declarativas
  // ("gasté 20 en el grifo") se registran.
  if (QUESTION_WORD_REGEX.test(normalizedText)) return null;

  if (MANUAL_EXPENSE_DECLARATIVE_VERBS.some((verb) => startsNear(normalizedText, verb))) {
    return { type: "EXPENSE" };
  }
  if (MANUAL_INCOME_DECLARATIVE_VERBS.some((verb) => startsNear(normalizedText, verb))) {
    return { type: "INCOME" };
  }
  return null;
}

/** "...gasto hacia/en/a/de STARBUCKS, colócalo..." -> "starbucks". */
function extractMerchantRuleCriterion(normalizedText: string): string | null {
  const match = normalizedText.match(
    /(?:gasto|gastos|movimiento|movimientos)s?\s+(?:hacia|en|a|de)\s+([a-z0-9ñ\s]+?)(?:\s*,|\s+(?:coloc\w*|pon\w*|categoriz\w*|mand\w*|marc\w*|v[ae]n?\b))/
  );
  const text = match?.[1]?.trim();
  return text && text.length > 1 ? text : null;
}

interface AmountRuleCriterion {
  type: "AMOUNT_GREATER_THAN" | "AMOUNT_LESS_THAN" | "AMOUNT_EQUALS";
  amount: number;
  label: string;
}

/** "gastos mayores/menores/iguales a S/N" -> operador + monto. */
function extractAmountRuleCriterion(normalizedText: string): AmountRuleCriterion | null {
  const numberPattern = `(?:s\\/\\.?|pen)?\\s*(\\d+(?:[.,]\\d{1,2})?)`;
  const gt = normalizedText.match(new RegExp(`mayor(?:es)?\\s+(?:o\\s+igual\\s+)?a\\s+${numberPattern}`));
  if (gt) return { type: "AMOUNT_GREATER_THAN", amount: parseFloat(gt[1].replace(",", ".")), label: "mayor a" };

  const lt = normalizedText.match(new RegExp(`menor(?:es)?\\s+(?:o\\s+igual\\s+)?a\\s+${numberPattern}`));
  if (lt) return { type: "AMOUNT_LESS_THAN", amount: parseFloat(lt[1].replace(",", ".")), label: "menor a" };

  const eq = normalizedText.match(new RegExp(`igual(?:es)?\\s+a\\s+${numberPattern}`));
  if (eq) return { type: "AMOUNT_EQUALS", amount: parseFloat(eq[1].replace(",", ".")), label: "igual a" };

  return null;
}

// Frases conectoras que en un mensaje de CREACIÓN DE REGLA introducen la
// categoría de DESTINO explícita, ej. "...va a Alimentación", "...colócalo
// en Transporte". Solo se usan para ese flujo puntual (ver más abajo en
// handleIncomingMessage): buscar el alias de categoría nada más en el texto
// que viene después de una de estas frases evita que un alias que aparezca
// antes, como parte del CRITERIO de la regla (ej. "taxi" en "todo gasto en
// Taxi va a Movimientos financieros"), se cuele como si fuera el destino.
// El resto de flujos (confirmar/corregir categoría de una transacción)
// siguen usando resolveCategoryFromText sobre el mensaje completo — ahí no
// hay un "criterio" separado del "destino" que puedan confundirse.
const RULE_TARGET_CATEGORY_CONNECTORS = [
  "en la categoria de", "en la categoria", "categorizalo como", "categorizado como",
  "clasificalo como", "van a", "vayan a", "va a", "vaya a", "coloca en", "colocalo en",
  "ponlo en", "pon en", "manda a", "mandalo a", "marca como", "marcalo como",
];

/**
 * Recorta el texto al fragmento que viene después de la ÚLTIMA frase
 * conectora encontrada (la más cercana al final, por si el criterio de la
 * regla también contiene alguna de estas palabras). Si no aparece ninguna,
 * devuelve el texto completo sin recortar — comportamiento actual, usado
 * como fallback.
 */
function extractRuleTargetCategoryText(normalizedText: string): string {
  let bestStart = -1;
  let bestEnd = -1;
  for (const connector of RULE_TARGET_CATEGORY_CONNECTORS) {
    const idx = normalizedText.lastIndexOf(connector);
    if (idx > bestStart) {
      bestStart = idx;
      bestEnd = idx + connector.length;
    }
  }
  return bestStart === -1 ? normalizedText : normalizedText.slice(bestEnd).trim();
}

/**
 * Resuelve la categoría de DESTINO de una regla nueva: primero busca el
 * alias solo en el fragmento después del conector ("va a X", "colócalo en
 * X"...); si eso no encuentra nada (o no hay conector), cae a buscar en el
 * mensaje completo, igual que antes.
 */
function resolveRuleTargetCategory(
  normalizedText: string,
  categories: { id: string; name: string }[]
): { id: string; name: string } | null {
  const targetText = extractRuleTargetCategoryText(normalizedText);
  return resolveCategoryFromText(targetText, categories) ?? resolveCategoryFromText(normalizedText, categories);
}

/**
 * Recorta un comando de recategorización ("cambia el gasto de X a Y") al
 * fragmento ANTES de la categoría de destino, para buscar la transacción
 * (por monto/nombre) sin que la categoría se cuele como si fuera parte del
 * nombre buscado. Mismo vocabulario de conectores que resolveRuleTargetCategory,
 * más la preposición "a" sola (muy común en este comando puntual: "cambia
 * X a Y"), con límites de palabra (\b) para no cortar dentro de otra palabra.
 */
function extractRecategorizeIdentificationText(normalizedText: string): string {
  const connectors = [...RULE_TARGET_CATEGORY_CONNECTORS, "a"];
  let bestStart = -1;
  for (const connector of connectors) {
    const regex = new RegExp(`\\b${connector}\\b`, "g");
    let match: RegExpExecArray | null;
    while ((match = regex.exec(normalizedText)) !== null) {
      if (match.index > bestStart) bestStart = match.index;
    }
  }
  return bestStart === -1 ? normalizedText : normalizedText.slice(0, bestStart).trim();
}

// Cuántos movimientos recientes se muestran en el primer mensaje de una
// consulta por comercio, antes de ofrecer verlos todos.
const MERCHANT_QUERY_PAGE_SIZE = 10;

/**
 * "cuánto gasté/he gastado/llevo gastado/voy gastando/llevo gastando/voy en X": misma
 * intención que "gastos en X". Texto ya normalizado (sin tildes, minúsculas).
 */
const HOW_MUCH_SPENT_ON =
  /cuanto\s+(?:(?:he|llevo|voy|ando|estoy)\s+)?(?:gast(?:e|o|ado|ando)|invertido|invirtiendo)\s+(?:ya\s+|hasta\s+ahora\s+|este\s+mes\s+)?(?:en|de|por)\s+(.+)/;

/**
 * "detalle de gastos hacia/en/a/con X", "gastos hacia/en/a/con X",
 * "cuánto le he pagado a X", "cuánto le pagué a X" -> "X" (recortado de
 * coletillas de cortesía y signos de puntuación al final). Nace como una
 * intención de solo lectura distinta al resumen general (SUMMARY_INTENT_PHRASES),
 * que no apunta a un comercio específico — por eso se detecta con patrones
 * propios en vez de sumarse a esa lista.
 */
interface DateRangeMatch {
  start: Date;
  end: Date;
  label: string;
}

/** Rango "este mes" (día 1 hasta hoy incluido) — es el período por defecto de la consulta por categoría. */
function monthToDateRange(): DateRangeMatch {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { start, end, label: "este mes" };
}

/**
 * Rangos de fecha que se pueden mencionar dentro de una consulta por
 * comercio o por categoría (ej. "gastos hacia X en lo que va del mes").
 * Mismo vocabulario que extractSummaryDateRange, pero acá cada patrón
 * guarda también el texto que matcheó, para poder recortarlo del mensaje
 * ANTES de extraer el nombre del comercio/categoría — si no se recorta, la
 * frase de fecha se cuela como si fuera parte de lo buscado (bug real
 * detectado: "olga huaman en lo que va del mes" no coincide con ningún
 * merchant real, así que la búsqueda no encontraba nada aunque sí
 * existieran movimientos).
 */
const MERCHANT_QUERY_DATE_PATTERNS: { regex: RegExp; toRange: (match: RegExpMatchArray) => DateRangeMatch }[] = [
  {
    regex: /en lo que va del mes|en lo que va de mes|este mes/,
    toRange: () => monthToDateRange(),
  },
  {
    regex: /en lo que va de la semana|en lo que va de semana|esta semana/,
    toRange: () => {
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const diffToMonday = (now.getDay() + 6) % 7;
      const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - diffToMonday);
      const end = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1);
      return { start, end, label: "esta semana" };
    },
  },
  {
    regex: /ultimos?\s+(\d+)\s+dias?/,
    toRange: (match) => {
      const n = Math.max(1, parseInt(match[1], 10));
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - (n - 1));
      const end = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() + 1);
      return { start, end, label: `últimos ${n} días` };
    },
  },
  {
    regex: /\bhoy\b/,
    toRange: () => {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      return { start, end: new Date(start.getTime() + 86_400_000), label: "hoy" };
    },
  },
  {
    regex: /\bayer\b/,
    toRange: () => {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      return { start, end: new Date(start.getTime() + 86_400_000), label: "ayer" };
    },
  },
  {
    regex: /\banteayer\b/,
    toRange: () => {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2);
      return { start, end: new Date(start.getTime() + 86_400_000), label: "anteayer" };
    },
  },
];

/** Busca un rango de fecha mencionado en el texto; devuelve también el texto exacto que matcheó, para recortarlo. */
function extractMerchantQueryDateRange(normalizedText: string): { range: DateRangeMatch; matchedText: string } | undefined {
  for (const { regex, toRange } of MERCHANT_QUERY_DATE_PATTERNS) {
    const match = normalizedText.match(regex);
    if (match) return { range: toRange(match), matchedText: match[0] };
  }
  return undefined;
}

/**
 * "detalle de gastos hacia/en/a/con X", "gastos hacia/en/a/con X",
 * "cuánto le he pagado a X", "cuánto le pagué a X" -> comercio (recortado
 * de coletillas de cortesía, signos de puntuación, y cualquier rango de
 * fecha mencionado, que se devuelve aparte en `dateRange`). Nace como una
 * intención de solo lectura distinta al resumen general (SUMMARY_INTENT_PHRASES),
 * que no apunta a un comercio específico — por eso se detecta con patrones
 * propios en vez de sumarse a esa lista.
 */
function extractMerchantQuery(normalizedText: string): { merchant: string; dateRange?: DateRangeMatch } | null {
  const dateMatch = extractMerchantQueryDateRange(normalizedText);
  // Se quita la frase de fecha ANTES de buscar el comercio, para que no quede pegada al final del fragmento capturado.
  const textForMerchant = dateMatch ? normalizedText.replace(dateMatch.matchedText, " ") : normalizedText;

  const patterns = [
    /(?:detalle de )?gastos?\s+(?:hacia|en|con|a)\s+(.+)/,
    /cuanto\s+(?:le\s+)?(?:he\s+)?pagad[oa]\s+a\s+(.+)/,
    /cuanto\s+le\s+pague\s+a\s+(.+)/,
    // "cuánto (he) gastado en Rappi": solo llega acá si X NO resolvió a una categoría (se prueba antes).
    HOW_MUCH_SPENT_ON,
  ];
  for (const pattern of patterns) {
    const match = textForMerchant.match(pattern);
    if (!match) continue;
    const cleaned = match[1]
      .replace(/\b(por favor|porfavor|please)\b/g, "")
      .replace(/[?.!,]+$/g, "")
      .trim();
    if (cleaned.length > 1) return { merchant: cleaned, dateRange: dateMatch?.range };
  }
  return null;
}

type ConfirmedTxWithCategory = PendingTransaction;

/**
 * "detalle de X", "gastos en X", "cuánto gasté en X", "resumen de X" -> la
 * categoría real que resuelva X (recortado de fecha y coletillas), o null
 * si X no resuelve a ninguna categoría del usuario — en ese caso NO es una
 * consulta por categoría (puede ser una consulta por comercio, que se
 * evalúa aparte en handleIncomingMessage). Comparte conectores con la
 * consulta por comercio ("gastos en X"), así que se intenta ANTES: una
 * categoría real de Gastia nunca es también el nombre de un comercio real.
 */
function extractCategoryQuery(
  normalizedText: string,
  categories: { id: string; name: string }[]
): { category: { id: string; name: string }; dateRange: DateRangeMatch } | null {
  const dateMatch = extractMerchantQueryDateRange(normalizedText);
  const textForCategory = dateMatch ? normalizedText.replace(dateMatch.matchedText, " ") : normalizedText;

  const patterns = [
    /(?:detalle de )?gastos?\s+(?:hacia|en|con|a)\s+(.+)/,
    HOW_MUCH_SPENT_ON,
    /cuanto\s+(?:llevo|voy)\s+en\s+(.+)/,
    /resumen\s+de\s+(.+)/,
    /detalle\s+de\s+(.+)/,
  ];
  for (const pattern of patterns) {
    const match = textForCategory.match(pattern);
    if (!match) continue;
    const cleaned = match[1]
      .replace(/\b(por favor|porfavor|please)\b/g, "")
      .replace(/[?.!,]+$/g, "")
      .trim();
    if (cleaned.length <= 1) continue;
    const category = resolveCategoryFromText(cleaned, categories);
    if (category) return { category, dateRange: dateMatch?.range ?? monthToDateRange() };
  }
  return null;
}

/** Total CONFIRMED (no eliminadas) de una categoría en un rango de fecha, más recientes primero. */
async function findConfirmedByCategory(
  userId: string,
  categoryId: string,
  dateRange: DateRangeMatch
): Promise<ConfirmedTxWithCategory[]> {
  return prisma.transaction.findMany({
    where: {
      userId,
      status: { in: [...COUNTED_STATUSES] },
      deletedAt: null,
      categoryId,
      occurredAt: { gte: dateRange.start, lt: dateRange.end },
    },
    include: { category: true },
    orderBy: { occurredAt: "desc" },
  });
}

/** Mensaje inicial de la consulta por categoría: solo el agregado (total y cantidad), sin listar movimientos todavía. */
function buildCategoryQueryReply(
  category: { name: string },
  transactions: ConfirmedTxWithCategory[],
  dateRange: DateRangeMatch
): string {
  const icon = CATEGORY_ICON_BY_NAME.get(category.name) ?? FALLBACK_CATEGORY_ICON;
  if (transactions.length === 0) {
    return `${icon} *${category.name} — ${dateRange.label}*\n\nNo tienes movimientos confirmados en esta categoría por ahora.`;
  }
  const totalLine = formatTotalsByCurrency(transactions.map((t) => ({ currency: t.currency, amount: Number(t.amount) })));
  return [
    `${icon} *${category.name} — ${dateRange.label}*`,
    "",
    `Llevas ${totalLine} en ${transactions.length} movimiento${transactions.length === 1 ? "" : "s"} confirmado${transactions.length === 1 ? "" : "s"}.`,
    "",
    "¿Te detallo cada movimiento uno por uno?",
  ].join("\n");
}

/** Listado individual (hasta MERCHANT_QUERY_PAGE_SIZE) tras confirmar que sí quiere el detalle de una consulta por categoría. */
function buildCategoryItemizedReply(category: { name: string }, transactions: ConfirmedTxWithCategory[]): string {
  const icon = CATEGORY_ICON_BY_NAME.get(category.name) ?? FALLBACK_CATEGORY_ICON;
  const shown = transactions.slice(0, MERCHANT_QUERY_PAGE_SIZE);
  const lines = [`${icon} *Gastos de ${category.name}*`, ""];
  shown.forEach((t) => {
    const who = t.merchant || t.description || "Movimiento";
    lines.push(`• ${formatTxnDate(t)} · ${formatAmount(t)} · ${who}`);
  });
  if (transactions.length > shown.length) {
    lines.push("", `...y ${transactions.length - shown.length} más.`);
  }
  return lines.join("\n");
}

/**
 * CONFIRMED y PENDING_CONFIRMATION (no eliminadas) cuyo comercio contiene el
 * fragmento, cada grupo más reciente primero, opcionalmente acotadas a un
 * rango de fecha. Las pendientes son solo para mostrarlas informativamente
 * en la consulta (ver buildMerchantQueryReply) — esta función no las
 * distingue por urgencia ni ofrece confirmarlas/rechazarlas, eso sigue
 * siendo un flujo aparte (swipe-reply, botones, o texto libre).
 */
async function findConfirmedByMerchant(
  userId: string,
  merchantFragment: string,
  dateRange?: DateRangeMatch
): Promise<{ confirmed: ConfirmedTxWithCategory[]; pending: ConfirmedTxWithCategory[] }> {
  const queryWords = toContentWords(merchantFragment);
  const candidates = await prisma.transaction.findMany({
    where: {
      userId,
      status: { in: ["CONFIRMED", "AUTO_CONFIRMED", "PENDING_CONFIRMATION"] },
      deletedAt: null,
      ...(dateRange ? { occurredAt: { gte: dateRange.start, lt: dateRange.end } } : {}),
    },
    include: { category: true },
    orderBy: { occurredAt: "desc" },
  });
  const matches = candidates.filter((t) => t.merchant && textContainsAllWords(t.merchant, queryWords));
  return {
    confirmed: matches.filter((t) => t.status === "CONFIRMED" || t.status === "AUTO_CONFIRMED"),
    pending: matches.filter((t) => t.status === "PENDING_CONFIRMATION"),
  };
}

/**
 * Mensaje inicial de la consulta: cantidad y total de los CONFIRMED (el
 * total nunca mezcla con los pendientes) con los más recientes (hasta
 * MERCHANT_QUERY_PAGE_SIZE), y si hay PENDING_CONFIRMATION que coinciden,
 * una sección aparte claramente marcada, solo informativa (sin oferta de
 * confirmar/rechazar desde acá). La paginación ("¿quieres ver el resto?")
 * sigue aplicando solo a los confirmados.
 */
function buildMerchantQueryReply(
  merchantFragment: string,
  confirmed: ConfirmedTxWithCategory[],
  pending: ConfirmedTxWithCategory[],
  dateRange?: DateRangeMatch
): { reply: string; displayMerchant: string; shownCount: number } {
  const displayMerchant = (confirmed[0] ?? pending[0])?.merchant || capitalize(merchantFragment);
  const shown = confirmed.slice(0, MERCHANT_QUERY_PAGE_SIZE);
  const totalLine = formatTotalsByCurrency(confirmed.map((t) => ({ currency: t.currency, amount: Number(t.amount) })));
  const periodSuffix = dateRange ? ` — ${dateRange.label}` : "";

  const lines = [`🔎 *Gastos hacia ${displayMerchant}${periodSuffix}*`, ""];

  if (confirmed.length > 0) {
    lines.push(
      `${confirmed.length} confirmado${confirmed.length === 1 ? "" : "s"} · Total: ${totalLine}`,
      ""
    );
    shown.forEach((t) => {
      const detail = t.description ? ` — ${t.description}` : "";
      lines.push(`• ${formatTxnDate(t)} · ${formatAmount(t)}${detail}`);
    });
    if (confirmed.length > shown.length) {
      lines.push(
        "",
        `Te muestro los ${shown.length} más recientes. ¿Quieres ver los ${confirmed.length - shown.length} que faltan? Responde *sí* para verlos todos.`
      );
    }
  } else {
    lines.push("Todavía no tienes ningún movimiento confirmado de este comercio.");
  }

  if (pending.length > 0) {
    const pendingTotalsByType = formatPendingTotalsByType(
      pending.map((t) => ({ type: t.type, currency: t.currency, amount: Number(t.amount) }))
    );
    lines.push(
      "",
      `⏳ *Aún sin confirmar* (${pending.length}, no suman al total de arriba):`,
      pendingTotalsByType
    );
    pending.forEach((t) => {
      const detail = t.description ? ` — ${t.description}` : "";
      lines.push(`• ${formatTxnDate(t)} · ${formatAmount(t)}${detail}`);
    });
  }

  return { reply: lines.join("\n"), displayMerchant, shownCount: shown.length };
}

// Pregunta de seguimiento a una consulta por comercio: "¿en qué categoría
// están esos gastos?" — depende de recordar el último comercio consultado
// (ver MerchantQueryFollowUp), no repite el nombre del comercio.
const CATEGORY_GROUPING_FOLLOWUP_PHRASES = [
  "en que categoria estan", "en que categorias estan", "en que categoria van",
  "en que categoria caen", "que categoria tienen", "que categorias tienen",
];
function detectCategoryGroupingFollowup(normalizedText: string): boolean {
  return CATEGORY_GROUPING_FOLLOWUP_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

function buildCategoryGroupingReply(merchant: string, transactions: ConfirmedTxWithCategory[]): string {
  const byCategory = new Map<string, { name: string; icon: string; currency: string; amount: number; count: number }>();
  for (const t of transactions) {
    const name = t.category?.name ?? "Sin categoría";
    const icon = t.category ? CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON : "❔";
    const key = `${t.categoryId ?? "sin-categoria"}|${t.currency}`;
    const entry = byCategory.get(key) ?? { name, icon, currency: t.currency, amount: 0, count: 0 };
    entry.amount += Number(t.amount);
    entry.count += 1;
    byCategory.set(key, entry);
  }
  const sorted = [...byCategory.values()].sort((a, b) => b.amount - a.amount);

  const lines = [`🏷️ *Categoría de tus gastos hacia ${merchant}*`, ""];
  sorted.forEach((c) => {
    lines.push(`${c.icon} ${c.name}: ${c.currency} ${fmtNum(c.amount)} (${c.count} mov.)`);
  });
  if (sorted.length === 1) lines.push("", "Todos están en la misma categoría.");
  return lines.join("\n");
}

const SHOW_ALL_FOLLOWUP_PHRASES = [
  "todos", "todas", "muestra", "muestralos", "muestralas",
  "ver todos", "ver todas", "verlos todos", "verlas todas", "dale", "detall",
];
function wantsToSeeAllFollowUp(normalizedText: string): boolean {
  return detectConfirmWordIntent(normalizedText) || SHOW_ALL_FOLLOWUP_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

function declinesFollowUp(normalizedText: string): boolean {
  return REJECT_WORDS.has(normalizedText) || /asi esta bien|no gracias|nada mas|no hace falta|no es necesario/.test(normalizedText);
}

// Cuántas pendientes se detallan como máximo en el mensaje del resumen de
// pendientes — la aprobación en bloque y la revisión uno por uno siguen
// aplicando a TODAS, esto es solo para no mandar un mensaje kilométrico.
const PENDING_SUMMARY_DISPLAY_LIMIT = 15;

/** TODAS las PENDING_CONFIRMATION del usuario (no eliminadas), sin filtro de comercio ni de fecha, más recientes primero. */
async function findAllPendingConfirmation(userId: string): Promise<ConfirmedTxWithCategory[]> {
  return prisma.transaction.findMany({
    where: { userId, status: "PENDING_CONFIRMATION", deletedAt: null },
    include: { category: true },
    orderBy: { occurredAt: "desc" },
  });
}

/** Una línea de la lista de pendientes: fecha, monto, comercio y categoría sugerida (o "sin categoría"). */
function formatPendingLine(t: ConfirmedTxWithCategory, index: number): string {
  const who = t.merchant || t.description || "Movimiento";
  const catLine = t.category
    ? ` · ${CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON} ${t.category.name}`
    : " · sin categoría sugerida";
  return `${index}. ${formatTxnDate(t)} · ${formatAmount(t)} · ${who}${catLine}`;
}

/**
 * Lista numerada de pendientes (monto, comercio, categoría sugerida si la
 * tiene) con el total bien visible ANTES de preguntar si se aprueban en
 * bloque — el usuario tiene que ver cuánto dinero está en juego antes de
 * decidir, no después (aprobar en bloque modifica varias transacciones a
 * la vez, así que no se puede pedir esa confirmación a ciegas).
 */
function buildPendingSummaryReply(pending: ConfirmedTxWithCategory[]): string {
  const shown = pending.slice(0, PENDING_SUMMARY_DISPLAY_LIMIT);
  const totalsByType = formatPendingTotalsByType(pending.map((t) => ({ type: t.type, currency: t.currency, amount: Number(t.amount) })));

  const lines = [`📋 *Tienes ${pending.length} movimiento${pending.length === 1 ? "" : "s"} sin confirmar*`, ""];
  shown.forEach((t, i) => lines.push(formatPendingLine(t, i + 1)));
  if (pending.length > shown.length) {
    lines.push("", `...y ${pending.length - shown.length} más.`);
  }

  lines.push(
    "",
    "💰 *Suman en total:*",
    totalsByType,
    "",
    "¿Los apruebo todos de una vez, los revisamos uno por uno, o los dejamos pendientes por ahora?"
  );
  return lines.join("\n");
}

/**
 * Siguiente tanda de pendientes que no aparecieron en un
 * buildPendingSummaryReply anterior (paginación de "mostrar más" — ver
 * PendingReviewFollowUp.shownCount). Mismo formato que la lista original
 * (fecha, monto, comercio, categoría) y misma pregunta al final, pero el
 * total es siempre el de TODAS las pendientes actuales, no solo las de
 * esta tanda — el usuario sigue decidiendo sobre el conjunto completo.
 */
function buildPendingSummaryContinuationReply(allPendingNow: ConfirmedTxWithCategory[], batch: ConfirmedTxWithCategory[]): string {
  const totalsByType = formatPendingTotalsByType(
    allPendingNow.map((t) => ({ type: t.type, currency: t.currency, amount: Number(t.amount) }))
  );

  const lines = [`📋 *Los siguientes ${batch.length} pendiente${batch.length === 1 ? "" : "s"}:*`, ""];
  batch.forEach((t, i) => lines.push(formatPendingLine(t, i + 1)));

  lines.push(
    "",
    "💰 *Suman en total (todos los pendientes):*",
    totalsByType,
    "",
    "¿Los apruebo todos de una vez, los revisamos uno por uno, o los dejamos pendientes por ahora?"
  );
  return lines.join("\n");
}

const APPROVE_ALL_PENDING_VERBS = [
  "aprueba", "aprobar", "apruebalas", "aprobarlas",
  "confirma", "confirmar", "confirmalas", "confirmarlas",
  "acepta", "aceptar", "aceptalas",
];
function wantsApproveAllPending(normalizedText: string): boolean {
  return /\btod[oa]s?\b/.test(normalizedText) || APPROVE_ALL_PENDING_VERBS.some((verb) => normalizedText.includes(verb));
}

const REVIEW_ONE_BY_ONE_PHRASES = [
  "una por una", "uno por uno", "de una en una", "de uno en uno",
  "una a una", "uno a uno", "de a una", "de a uno",
  "revisemoslas", "revisemoslos", "revisarlas de a una", "revisarlos de a uno",
];
function wantsReviewOneByOne(normalizedText: string): boolean {
  return REVIEW_ONE_BY_ONE_PHRASES.some((phrase) => normalizedText.includes(phrase));
}

/**
 * Tercera opción del menú de 3 vías de buildPendingSummaryReply ("¿Los
 * apruebo todos de una vez, los revisamos uno por uno, o los dejamos
 * pendientes por ahora?") — "dejar pendiente(s)", "déjalas/déjalos
 * pendientes", "por ahora no", "después las/los reviso". A diferencia de
 * las otras dos opciones, esta NO hacía ninguna acción reconocible: antes
 * dependía por completo de declinesFollowUp (genérico, compartido con
 * merchant_query/category_query, pensado para "no"/"así está bien"), que no
 * cubre ninguna de estas frases — por eso "dejar pendiente por ahora", casi
 * literal al texto que el propio bot sugiere, caía al fallback genérico de
 * identificación de transacción en vez de simplemente confirmar la
 * decisión. Se usa \b (no substring plano) para no matchear de casualidad
 * dentro de otra palabra, mismo criterio que las otras dos opciones del menú.
 */
function wantsLeavePending(normalizedText: string): boolean {
  return (
    /\bdeja(r|mos)?\b[\s\S]*\bpendient/.test(normalizedText) ||
    /\bdejal[ao]s\b/.test(normalizedText) ||
    /\bpor ahora no\b/.test(normalizedText) ||
    /\bdespues\b[\s\S]*\brevis/.test(normalizedText)
  );
}

/**
 * Pide ver la siguiente tanda de pendientes que no aparecieron en la lista
 * anterior ("muéstrame los demás", "los 16 que faltan", "el resto",
 * "mostrar más"). Se usa DENTRO de la ventana de seguimiento de
 * PendingReviewFollowUp (bloque 0.35/0.36 más abajo), donde ser permisivo
 * (ej. "resto"/"demás" sueltos) no arrastra falsos positivos porque el
 * contexto ya está acotado: el usuario está reaccionando a una lista de
 * pendientes que le acabamos de mandar. Para el caso SIN ventana activa
 * (mensaje "en frío") se usa la versión más estricta de abajo.
 */
function wantsMorePendingFollowUp(normalizedText: string): boolean {
  return (
    /\b(mostrar|muestrame|muestra|ensename)\b.*\b(mas|demas|resto|faltan)\b/.test(normalizedText) ||
    /\b(demas|resto)\b/.test(normalizedText) ||
    /\bque faltan\b/.test(normalizedText)
  );
}

/**
 * Misma intención que wantsMorePendingFollowUp, pero para cuando NO hay una
 * ventana de PendingReviewFollowUp activa (nunca vio una lista, o expiró el
 * TTL) — acá "resto"/"demás" sueltos SÍ son demasiado genéricos (ej. "el
 * resto de la comida estaba rico" no tiene nada que ver), así que se exige
 * un verbo explícito de "mostrar" dirigido al bot, la frase completa "que
 * faltan", o un número seguido de "más"/"que faltan" (estilo "esos 16 más").
 */
function wantsMorePendingColdStart(normalizedText: string): boolean {
  return (
    /\b(mostrar|muestrame|muestra|ensename)\b.*\b(mas|demas|resto|faltan)\b/.test(normalizedText) ||
    /\bque faltan\b/.test(normalizedText) ||
    /\b\d+\s+(mas|que faltan)\b/.test(normalizedText)
  );
}

/**
 * Evalúa si una transacción YA EXISTENTE cumple el criterio de una regla
 * recién creada (Parte 3: aplicación retroactiva). Es un chequeo puntual de
 * un solo criterio contra un movimiento, distinto de findMatchingRuleCategory
 * en outlookSync.ts (que resuelve la prioridad entre VARIAS reglas activas
 * al categorizar un movimiento nuevo) — casos de uso distintos, no vale la
 * pena forzarlos a compartir una sola función.
 */
function transactionMatchesRule(
  rule: { type: string; value: string },
  t: { merchant: string | null; amount: unknown }
): boolean {
  switch (rule.type) {
    case "MERCHANT_CONTAINS":
      return !!t.merchant && normalizeText(t.merchant).includes(normalizeText(rule.value));
    case "AMOUNT_GREATER_THAN":
      return Number(t.amount) > parseFloat(rule.value);
    case "AMOUNT_LESS_THAN":
      return Number(t.amount) < parseFloat(rule.value);
    case "AMOUNT_EQUALS":
      return Math.abs(Number(t.amount) - parseFloat(rule.value)) < 0.01;
    default:
      return false;
  }
}

/** "gasto"/"traspaso"/"ingreso" (o botón equivalente) -> tipo de movimiento de la imagen. Sin match, null — nunca se adivina. */
function detectImageTransactionKind(normalizedText: string): "EXPENSE" | "TRANSFER" | "INCOME" | null {
  if (/\bgastos?\b/.test(normalizedText)) return "EXPENSE";
  if (/\btraspasos?\b|\bpropi[ao]s?\b/.test(normalizedText)) return "TRANSFER";
  if (/\bingresos?\b/.test(normalizedText)) return "INCOME";
  return null;
}

/**
 * Categoría para una captura clasificada como GASTO: reglas del usuario
 * (CategoryRule, evaluadas con el mismo criterio que la aplicación
 * retroactiva) primero, luego la sugerencia de Gemini, luego ninguna.
 */
async function resolveExpenseCategoryForImage(
  userId: string,
  recipient: string | undefined,
  amount: number,
  geminiSuggestedCategoryName: string | undefined,
  categories: { id: string; name: string }[]
): Promise<{ id: string; name: string } | undefined> {
  const activeRules = await prisma.categoryRule.findMany({
    where: { userId, isActive: true },
    include: { category: { select: { id: true, name: true } } },
    orderBy: RULE_ORDER_BY,
  });
  for (const rule of activeRules) {
    if (transactionMatchesRule(rule, { merchant: recipient ?? null, amount })) return rule.category;
  }

  if (geminiSuggestedCategoryName) {
    const match = categories.find((c) => normalizeText(c.name) === normalizeText(geminiSuggestedCategoryName));
    if (match) return match;
  }
  return undefined;
}

/**
 * Ya sabemos GASTO/TRASPASO/INGRESO — resuelve la categoría según lo
 * descrito arriba y crea la Transaction, reusando notifyPendingTransaction
 * para que entre al mismo flujo de confirmar/rechazar/corregir categoría
 * ya debuggeado en la Fase 3, en vez de reinventarlo para imágenes.
 */
async function finalizeImageTransaction(
  userId: string,
  userPhoneNumber: string | null | undefined,
  petLabel: PetPersona | null,
  pending: PendingImageClassification,
  kind: "EXPENSE" | "TRANSFER" | "INCOME"
): Promise<void> {
  const categories = await getCategories(userId);
  let category: { id: string; name: string } | undefined;

  if (kind === "EXPENSE") {
    category = await resolveExpenseCategoryForImage(userId, pending.recipient, pending.amount, pending.suggestedCategory, categories);
  } else if (kind === "INCOME") {
    category = categories.find((c) => normalizeText(c.name) === normalizeText("Ingresos"));
  } else {
    // Un traspaso entre cuentas propias no es ni gasto ni ingreso real —
    // "No considerar" tiene excludeFromTotals=true, así que no infla
    // ninguno de los dos totales (matemáticamente correcto). "Movimientos
    // financieros" queda solo como fallback si el usuario archivó "No
    // considerar" (no debería pasar, es una de las 9 categorías base).
    category =
      categories.find((c) => normalizeText(c.name) === normalizeText("No considerar")) ??
      categories.find((c) => normalizeText(c.name) === normalizeText("Movimientos financieros"));
  }

  const merchant = pending.recipient || pending.bankOrWallet || "Transferencia";
  const descriptionParts: string[] = [];
  if (pending.bankOrWallet) descriptionParts.push(pending.bankOrWallet);
  if (pending.operationNumber) descriptionParts.push(`Op. ${pending.operationNumber}`);
  if (pending.fee) descriptionParts.push(`Comisión ${pending.currency} ${fmtNum(pending.fee)}`);

  // TRASPASO no tiene su propio TransactionType en el schema (solo
  // EXPENSE/INCOME) — se guarda como EXPENSE, igual que ya se hace con las
  // "transferencias entre cuentas propias" existentes, para no inflar
  // ingresos con dinero que en realidad solo cambió de cuenta.
  const created = await prisma.transaction.create({
    data: {
      userId,
      type: kind === "INCOME" ? "INCOME" : "EXPENSE",
      amount: pending.amount,
      currency: pending.currency,
      merchant,
      description: descriptionParts.length > 0 ? descriptionParts.join(" · ") : undefined,
      categoryId: category?.id,
      source: "WHATSAPP_MANUAL",
      status: "PENDING_CONFIRMATION",
      occurredAt: pending.occurredAt,
    },
  });

  console.log(
    `WhatsApp: transacción creada desde captura de imagen -> ${created.id} (${kind}, ${pending.currency} ${pending.amount}, categoría: ${category?.name ?? "ninguna"})`
  );

  await notifyPendingTransaction(
    { ...created, category: category ? { name: category.name } : null },
    userPhoneNumber,
    petLabel
  );
}

/** Total confirmado (todo el tiempo, no solo el mes) en una categoría, agrupado por moneda. */
async function sumConfirmedAllTimeByCurrency(userId: string, categoryId: string): Promise<string> {
  const rows = await prisma.transaction.findMany({
    where: { userId, categoryId, status: { in: ["CONFIRMED", "AUTO_CONFIRMED"] }, deletedAt: null },
    select: { currency: true, amount: true },
  });
  if (rows.length === 0) return fmtNum(0);
  return formatTotalsByCurrency(rows.map((r) => ({ currency: r.currency, amount: Number(r.amount) })));
}

function formatAmount(t: Pick<Transaction, "currency" | "amount">): string {
  return `${t.currency} ${fmtNum(Number(t.amount))}`;
}

function formatShortDate(d: Date): string {
  return `${String(d.getDate()).padStart(2, "0")} ${MONTH_NAMES_ES[d.getMonth()]}`;
}

/** Fecha corta de un movimiento en hora de Lima (el contenedor corre en UTC). */
function formatTxnDate(t: { occurredAt: Date; source?: string | null }): string {
  return formatShortDate(limaWallTime(t));
}

function formatBankLabel(bankKey: string): string {
  return bankKey.replace(/_/g, " ").toUpperCase();
}

/**
 * Arma el cuerpo del mensaje "¿Lo anotamos?": un ícono distinto por campo,
 * y si la transacción ya tiene categoría asignada, usa el ícono real de
 * esa categoría en vez de uno genérico.
 */
function buildNotificationBody(
  t: Transaction & { category?: { name: string } | null },
  petLabel?: PetPersona | null
): string {
  const lines = [
    petLabel ? `${petLabel.emoji} *${petLabel.name} encontró un movimiento nuevo*` : "🧾 *Nuevo movimiento detectado*",
    "",
    `🏪 *Comercio:* ${t.merchant || t.description || "Sin nombre"}`,
    `💵 *Monto:* ${formatAmount(t)}`,
  ];

  if (t.category) {
    const icon = CATEGORY_ICON_BY_NAME.get(t.category.name) ?? FALLBACK_CATEGORY_ICON;
    lines.push(`${icon} *Categoría:* ${t.category.name}`);
  }

  lines.push(`🗓️ *Fecha:* ${formatTxnDate(t)}`);
  if (t.bankKey) lines.push(`🏛️ *Banco:* ${formatBankLabel(t.bankKey)}`);

  lines.push("", "¿Lo registramos?");

  return lines.join("\n");
}

/** Suma simple de lo confirmado en una categoría durante el mes actual. */
async function sumConfirmedThisMonth(userId: string, categoryId: string): Promise<number | null> {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);

  const result = await prisma.transaction.aggregate({
    where: {
      userId,
      categoryId,
      status: { in: ["CONFIRMED", "AUTO_CONFIRMED"] },
      deletedAt: null,
      occurredAt: { gte: start, lt: end },
    },
    _sum: { amount: true },
  });

  return result._sum.amount ? Number(result._sum.amount) : null;
}

/**
 * Marca la transacción como CONFIRMED (opcionalmente reasignando su
 * categoría) y arma el mensaje de respuesta, incluyendo el total del mes
 * en esa categoría cuando hay una. Se usa tanto para la confirmación
 * simple ("sí") como para la corrección de categoría por texto libre.
 */
async function confirmTransaction(
  pending: PendingTransaction,
  userId: string,
  petLabel: PetPersona | null,
  categoryOverride?: { id: string; name: string }
): Promise<string> {
  setCurrentTxn(pending.id);
  await prisma.transaction.update({
    where: { id: pending.id },
    data: {
      status: "CONFIRMED",
      confirmedAt: new Date(),
      ...(categoryOverride ? { categoryId: categoryOverride.id } : {}),
    },
  });

  queueWebButtons([{ id: `web_del:${pending.id}`, title: "🗑️ Eliminar" }]);
  const who = pending.merchant || pending.description || "el movimiento";
  let reply = petLabel
    ? `${petLabel.emoji} *${petLabel.name} ya lo guardó:* ${formatAmount(pending)} en ${who}.`
    : `✅ *Anotado:* ${formatAmount(pending)} en ${who}.`;

  const categoryId = categoryOverride?.id ?? pending.categoryId;
  const categoryName = categoryOverride?.name ?? pending.category?.name;
  if (categoryId && categoryName) {
    const monthTotal = await sumConfirmedThisMonth(userId, categoryId);
    if (monthTotal !== null) {
      reply += `\nLlevas ${pending.currency} ${fmtNum(monthTotal)} en ${categoryName} este mes.`;
    }
  }

  return reply;
}

/**
 * Cambia la categoría de un gasto que YA está CONFIRMED (identificado por
 * detalles, ej. "cambia el gasto de Oscar Saavedra a Yape/Plin") — no
 * requiere confirmación extra porque, a diferencia de eliminar, no es
 * destructivo ni pierde datos.
 */
async function recategorizeConfirmedTransaction(
  pending: PendingTransaction,
  userId: string,
  from: string,
  category: { id: string; name: string }
): Promise<void> {
  setCurrentTxn(pending.id);
  await prisma.transaction.update({
    where: { id: pending.id },
    data: { categoryId: category.id },
  });

  const who = pending.merchant || pending.description || "el movimiento";
  const icon = CATEGORY_ICON_BY_NAME.get(category.name) ?? FALLBACK_CATEGORY_ICON;
  let reply = `✅ *Listo:* ${formatAmount(pending)} en ${who} ahora está en ${icon} *${category.name}*.`;

  const monthTotal = await sumConfirmedThisMonth(userId, category.id);
  if (monthTotal !== null) {
    reply += `\nLlevas ${pending.currency} ${fmtNum(monthTotal)} en ${category.name} este mes.`;
  }

  await sendTextMessage(from, reply);
}

async function rejectTransaction(pending: PendingTransaction, from: string, petLabel: PetPersona | null): Promise<void> {
  await prisma.transaction.update({
    where: { id: pending.id },
    data: { status: "REJECTED" },
  });
  await sendTextMessage(
    from,
    petLabel ? `${petLabel.emoji} ${petLabel.name} lo dejó pasar esta vez 👍 no quedó registrado.` : "Entendido, no lo anotamos. 👍"
  );
}

/**
 * Elimina (lógicamente) un gasto ya CONFIRMED: setea deletedAt, sin tocar
 * el status. Es reversible — ver restoreDeletedTransaction. Se llama solo
 * después de la confirmación explícita del usuario.
 */
/**
 * Línea "🏷️ Nombre de categoría" para mostrar en mensajes de eliminar/
 * restaurar, o "" si no hay categoría (ni asignada ni corregida). `override`
 * gana sobre la categoría que ya tenía la transacción, para reflejar una
 * corrección aplicada en el mismo mensaje que restaura.
 */
function categoryLine(pending: PendingTransaction, override?: { name: string }): string {
  const name = override?.name ?? pending.category?.name;
  if (!name) return "";
  const icon = CATEGORY_ICON_BY_NAME.get(name) ?? FALLBACK_CATEGORY_ICON;
  return `\n${icon} ${name}`;
}

async function deleteConfirmedTransaction(pending: PendingTransaction, from: string): Promise<void> {
  await prisma.transaction.update({
    where: { id: pending.id },
    data: { deletedAt: new Date() },
  });
  const who = pending.merchant || pending.description || "el movimiento";
  await sendTextMessage(from, `🗑️ *Eliminado:* ${formatAmount(pending)} en ${who}.${categoryLine(pending)}`);
}

/**
 * Revierte un borrado lógico (deletedAt -> null), opcionalmente
 * reasignando la categoría si el mensaje que pidió restaurar también
 * mencionó una corrección (ej. "vuelve a considerarlo, pero en transporte").
 */
async function restoreDeletedTransaction(
  pending: PendingTransaction,
  from: string,
  categoryOverride?: { id: string; name: string }
): Promise<void> {
  await prisma.transaction.update({
    where: { id: pending.id },
    data: {
      deletedAt: null,
      ...(categoryOverride ? { categoryId: categoryOverride.id } : {}),
    },
  });
  const who = pending.merchant || pending.description || "el movimiento";
  await sendTextMessage(from, `♻️ *Restaurado:* ${formatAmount(pending)} en ${who}.${categoryLine(pending, categoryOverride)}`);
}

/** Ejecuta una intención ya decidida (confirmar, rechazar, eliminar o restaurar) sobre una transacción específica. */
async function applyResolvedIntent(
  pending: PendingTransaction,
  userId: string,
  from: string,
  intent: ResolvedIntent,
  petLabel: PetPersona | null
): Promise<void> {
  if (intent.action === "reject") {
    await rejectTransaction(pending, from, petLabel);
    return;
  }
  if (intent.action === "delete") {
    await deleteConfirmedTransaction(pending, from);
    return;
  }
  if (intent.action === "restore") {
    await restoreDeletedTransaction(pending, from, intent.category);
    return;
  }
  if (intent.action === "recategorize") {
    if (intent.category) {
      await recategorizeConfirmedTransaction(pending, userId, from, intent.category);
    }
    return;
  }
  const reply = await confirmTransaction(pending, userId, petLabel, intent.category);
  await sendTextMessage(from, reply);
}

/**
 * Decide qué hacer con una transacción ya identificada cuando el mensaje
 * en sí no trae una intención clara detectada de antemano: sí/no exactos,
 * o una corrección de categoría por alias. Es el comportamiento "clásico"
 * (sin inferencia de intención), usado como último recurso.
 */
async function handleFreeformDecision(
  pending: PendingTransaction,
  userId: string,
  from: string,
  normalized: string,
  petLabel: PetPersona | null,
  rawText?: string
): Promise<void> {
  if (detectConfirmWordIntent(normalized)) {
    const reply = await confirmTransaction(pending, userId, petLabel);
    await sendTextMessage(from, reply);
    return;
  }

  if (REJECT_WORDS.has(normalized) || detectRejectIntent(normalized)) {
    await rejectTransaction(pending, from, petLabel);
    return;
  }

  // Solo categorías del mismo tipo que el movimiento (un gasto no puede quedar en "Ingresos" ni al revés).
  const categories = await getCategories(userId, pending.type === "INCOME" ? "INCOME" : "EXPENSE");
  const matchedCategory = resolveCategoryFromText(normalized, categories);

  if (matchedCategory) {
    const reply = await confirmTransaction(pending, userId, petLabel, matchedCategory);
    await sendTextMessage(from, reply);
    return;
  }

  // "guárdalo en Mascotas" y esa categoría no existe: ofrecemos crearla (o usar una parecida).
  const requestedName = rawText ? extractRequestedCategoryName(rawText) : null;
  if (requestedName) {
    await askAboutNewCategory(userId, from, requestedName, pending.id);
    return;
  }

  await sendTextMessage(
    from,
    'No entendí tu respuesta. Usa los botones o responde *Sí* o *No* para confirmar o descartar tu último movimiento, o dime en qué categoría va, por ejemplo "anótalo en transporte".'
  );
}

/**
 * Procesa la respuesta de un usuario a la pregunta "¿Lo anotamos?" mandada
 * por notifyPendingTransaction — texto libre ("sí"/"no"), el click en uno
 * de los botones interactivos, o una identificación por lenguaje natural
 * (ej. "anotar el gasto de ayer de 4 soles a Virgilio", que identifica Y
 * confirma en el mismo mensaje). Se llama desde POST /webhook.
 */
/** Cobro pendiente (modo solo lectura): el bot no registra nada y avisa una vez en la conversación. */
async function blockedByBilling(userId: string, from: string): Promise<boolean> {
  // Plan Gratis: sin bot de WhatsApp (el chat web sí). Se ignora en silencio: responder costaría un mensaje de Meta.
  if (!isWebChannel()) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { plan: true, planOverride: true, planOverrideUntil: true } });
    if (u && !PLAN_FEATURES[(await getEffectivePlan(u)).plan].whatsapp) {
      console.log(`WhatsApp: ${userId} está en un plan sin WhatsApp; se ignora el mensaje.`);
      return true;
    }
  }
  if (!(await isAccessRestricted(userId))) return false;
  await sendTextMessage(
    from,
    "Tu acceso está en modo solo lectura por un pago pendiente, así que no puedo registrar movimientos. Actualiza tu tarjeta en Configuración > Plan y suscripción de tu dashboard y todo vuelve a funcionar."
  );
  return true;
}

export async function handleIncomingMessage(
  from: string,
  text: string,
  contextMessageId?: string | null
): Promise<void> {
  beginTxnContext();
  const user = await findUserByWhatsappNumber(from);
  if (!user) {
    console.log(`WhatsApp: mensaje de un número no registrado (${from}), se ignora.`);
    return;
  }
  if (await blockedByBilling(user.id, from)) return;
  const petLabel = getPetLabel(user.petType, user.petName);

  const normalized = normalizeText(text);

  // -1) ¿Hay una clasificación de imagen pendiente (Fase 4: el usuario
  // reenvió una captura de transferencia y le preguntamos GASTO/TRASPASO/
  // INGRESO)? Va con la MÁXIMA prioridad de todo el archivo, antes incluso
  // que crear regla — misma lección que costaron los bugs reales de la
  // Fase 3: una pregunta pendiente del bot nunca debe caer en otra
  // interpretación por accidente. Si la respuesta no es clara, se vuelve a
  // preguntar (nunca se adivina), y el estado NO se borra para poder seguir
  // esperando la respuesta correcta.
  const pendingQueue = (pendingImageByUserId.get(user.id) ?? []).filter((p) => Date.now() - p.createdAt <= PENDING_IMAGE_TTL_MS);
  if (pendingQueue.length === 0) pendingImageByUserId.delete(user.id);
  else pendingImageByUserId.set(user.id, pendingQueue);
  if (pendingQueue.length > 0) {
    const kind = detectImageTransactionKind(normalized);
    if (kind) {
      // Si la respuesta cita una captura concreta, se resuelve ESA; si no, la más antigua.
      const byContext = contextMessageId ? pendingQueue.find((p) => p.messageId === contextMessageId) : undefined;
      const pendingImage = byContext ?? pendingQueue[0];
      const rest = pendingQueue.filter((p) => p !== pendingImage);
      if (rest.length > 0) pendingImageByUserId.set(user.id, rest);
      else pendingImageByUserId.delete(user.id);
      console.log(`WhatsApp: clasificación de imagen resuelta -> ${kind} (${byContext ? "por context.id" : "la más antigua"}, quedan ${rest.length}).`);
      await finalizeImageTransaction(user.id, user.phoneNumber, petLabel, pendingImage, kind);
      return;
    }
    // Solo se vuelve a preguntar si el mensaje no trae un context.id de otra cosa (p. ej. botones Anotar/Descartar).
    const isOtherContext = contextMessageId && !pendingQueue.some((p) => p.messageId === contextMessageId);
    if (!isOtherContext) {
      console.log(`WhatsApp: había una clasificación de imagen pendiente para ${from}, pero "${normalized}" no fue gasto/traspaso/ingreso claro; se vuelve a preguntar.`);
      await sendTextMessage(from, "No entendí. ¿Ese movimiento es un *gasto*, un *traspaso* entre tus propias cuentas, o un *ingreso*?");
      return;
    }
  }

  // -0.5) Saludo suelto ("hola", "buenas"...) sin nada más pegado — se
  // resuelve con un mensaje de bienvenida + mini-menú en vez de intentar
  // adivinar a qué transacción se refiere. Va después de la clasificación
  // de imagen pendiente (prioridad absoluta) pero antes de todo lo demás,
  // para que un saludo nunca termine cayendo en el fallback genérico de
  // "no logré identificar a qué movimiento te referías".
  if (detectGreetingIntent(normalized)) {
    console.log(`WhatsApp: SALUDO detectado de ${from}, respondiendo con menú de bienvenida.`);
    await sendTextMessage(from, buildGreetingReply(user.name, petLabel));
    return;
  }

  // -0.45) Agradecimiento suelto ("gracias", "muchas gracias", 👍…): se responde amable y no se interpreta como
  // movimiento ni cae en el "no logré identificar a qué movimiento te referías".
  const noPendingQuestion = !pendingCategoryByUserId.get(user.id) && !followUpByUserId.get(user.id) && !disambiguationByUserId.get(user.id);
  if (detectThanksIntent(normalized, noPendingQuestion)) {
    console.log(`WhatsApp: AGRADECIMIENTO detectado de ${from}, respondiendo.`);
    await sendTextMessage(from, buildThanksReply(user.name, petLabel));
    return;
  }

  // -0.4) Respuesta a "¿creo la categoría X?" / "¿uso la parecida?". Una respuesta que no tiene que ver
  // descarta la pregunta y sigue el flujo normal (no se queda atrapado al usuario).
  const pendingCat = pendingCategoryByUserId.get(user.id);
  if (pendingCat) {
    pendingCategoryByUserId.delete(user.id);
    if (Date.now() - pendingCat.createdAt <= PENDING_CATEGORY_TTL_MS) {
      const decision = detectCategoryDecision(normalized, !!pendingCat.similar, !!pendingCat.txnId);
      if (decision) {
        await resolvePendingCategory(user.id, from, petLabel, pendingCat, decision);
        return;
      }
    }
  }

  // -0.3) "crea la categoría Mascotas"
  const newCategoryName = extractNewCategoryName(text);
  if (newCategoryName) {
    console.log(`WhatsApp: intención de CREAR CATEGORÍA "${newCategoryName}" de ${from}.`);
    await handleCreateCategoryRequest(user.id, from, newCategoryName);
    return;
  }

  // 0) Intención de CREAR UNA REGLA de categorización automática — se
  // chequea primero entre las detecciones de intención "normales" (después
  // de la clasificación de imagen pendiente, que tiene prioridad absoluta):
  // sus frases disparadoras ("todo gasto", "siempre que", "gastos
  // mayores"...) no se cruzan con ninguna otra intención de este archivo,
  // pero mensajes como "todo gasto en Taxi va a Movimientos financieros"
  // SÍ calzan con los patrones de la consulta por categoría/comercio de
  // más abajo (mencionan una categoría o un comercio) — así que crear
  // regla tiene que ganar primero entre esas.
  if (detectCreateRuleIntent(normalized)) {
    console.log(`WhatsApp: intención de CREAR REGLA detectada de ${from}.`);

    const merchantCriterion = extractMerchantRuleCriterion(normalized);
    const amountCriterion = extractAmountRuleCriterion(normalized);
    const categories = await getCategories(user.id);
    const matchedCategory = resolveRuleTargetCategory(normalized, categories);

    const hasClearCriterion = (!!merchantCriterion) !== (!!amountCriterion); // exactamente uno de los dos, no ambos ni ninguno

    if (!matchedCategory || !hasClearCriterion) {
      await sendTextMessage(
        from,
        'No me quedó claro cómo armar esa regla. Decime algo como "todo gasto en Burger King va a Alimentación" o "los gastos mayores a 100 soles van a Movimientos financieros".'
      );
      return;
    }

    const ruleData = merchantCriterion
      ? { type: "MERCHANT_CONTAINS" as const, value: merchantCriterion, description: `el comercio contenga "${merchantCriterion}"` }
      : { type: amountCriterion!.type, value: String(amountCriterion!.amount), description: `el monto sea ${amountCriterion!.label} ${fmtNum(amountCriterion!.amount)}` };

    // Anti-duplicados: si ya existe una regla con el mismo criterio, no se
    // crea otra igual (pasaba al repetir el mismo pedido dos veces).
    const existingRule = await findEquivalentRule(user.id, ruleData.type, ruleData.value);
    let rule;
    if (existingRule && existingRule.categoryId === matchedCategory.id) {
      if (!existingRule.isActive) {
        await prisma.categoryRule.update({ where: { id: existingRule.id }, data: { isActive: true } });
      }
      console.log(`WhatsApp: regla duplicada omitida -> ya existía ${existingRule.id}.`);
      await sendTextMessage(
        from,
        `📏 Esa regla ya la tenías: cuando ${ruleData.description}, va directo a *${matchedCategory.name}*. ` +
          `${existingRule.isActive ? "" : "Estaba desactivada, así que la volví a activar. "}No hace falta crearla de nuevo.`
      );
      return;
    } else if (existingRule) {
      // Mismo criterio pero otra categoría: se actualiza la existente en vez
      // de dejar dos reglas que se contradicen.
      rule = await prisma.categoryRule.update({
        where: { id: existingRule.id },
        data: { categoryId: matchedCategory.id, isActive: true },
      });
      console.log(`WhatsApp: regla existente ${rule.id} actualizada -> ${matchedCategory.name}`);
      await sendTextMessage(
        from,
        `📏 Ya tenía una regla para ese criterio (iba a *${existingRule.category.name}*). La actualicé: ` +
          `de ahora en más, cuando ${ruleData.description}, lo mando a *${matchedCategory.name}*.`
      );
    } else {
      rule = await prisma.categoryRule.create({
        data: {
          userId: user.id,
          type: ruleData.type,
          value: ruleData.value,
          categoryId: matchedCategory.id,
          position: await topRulePosition(user.id),
          source: "WHATSAPP",
        },
      });
      console.log(`WhatsApp: regla creada -> ${rule.id} (${ruleData.type} "${ruleData.value}" -> ${matchedCategory.name})`);
      await sendTextMessage(
        from,
        `📏 Listo, apunté la regla: de ahora en más, cuando ${ruleData.description}, lo mando directo a *${matchedCategory.name}*. ` +
          `La puedes ver o editar cuando quieras en el dashboard, en la sección *Reglas*.`
      );
    }

    // Parte 3: ¿esta regla también aplica a movimientos que ya existen?
    // Modifica datos reales en bloque, así que solo se pregunta — nunca se
    // aplica sola. Si no hay ningún movimiento existente que coincida, no
    // hay nada que preguntar.
    const existingConfirmed = await prisma.transaction.findMany({
      where: { userId: user.id, status: "CONFIRMED", deletedAt: null },
      include: { category: true },
    });
    const retroactiveMatches = existingConfirmed.filter((t) => transactionMatchesRule(ruleData, t));

    if (retroactiveMatches.length > 0) {
      const currentBreakdown = new Map<string, number>();
      for (const t of retroactiveMatches) {
        const name = t.category?.name ?? "Sin categoría";
        currentBreakdown.set(name, (currentBreakdown.get(name) ?? 0) + 1);
      }
      const breakdownLine = [...currentBreakdown.entries()].map(([name, count]) => `${name} (${count})`).join(", ");
      const n = retroactiveMatches.length;

      console.log(`WhatsApp: la regla nueva también coincide con ${n} movimiento(s) ya existente(s), preguntando si aplicarla retroactivamente.`);
      await sendTextMessage(
        from,
        `Ojo: también tienes ${n} gasto${n === 1 ? "" : "s"} ya registrado${n === 1 ? "" : "s"} que cumple${n === 1 ? "" : "n"} esta regla, ` +
          `ahorita en ${breakdownLine}. ¿Los paso también a *${matchedCategory.name}*? Responde *sí* para actualizarlos, o *no* para dejarlos como están.`
      );

      followUpByUserId.set(user.id, {
        createdAt: Date.now(),
        context: {
          type: "retroactive_rule",
          categoryId: matchedCategory.id,
          categoryName: matchedCategory.name,
          transactionIds: retroactiveMatches.map((t) => t.id),
        },
      });
    }

    return;
  }

  // 0.05) Intención de CREAR UNA TRANSACCIÓN manualmente por texto libre
  // ("anotar gasto de 10 dólares en pago a suscripción de github"). Ya pasó
  // la detección de CREAR REGLA (0), así que un mensaje ambiguo entre las
  // dos ya se resolvió a favor de la regla. IMPORTANTE: esto SIEMPRE pasa
  // por el mismo flujo de PENDING_CONFIRMATION + notifyPendingTransaction
  // que ya usa todo lo demás — nunca se anuncia "¡listo, registrado!" sin
  // haber creado antes la fila en la base de datos.
  const manualTxnIntent = detectManualTransactionIntent(normalized);
  if (manualTxnIntent) {
    console.log(`WhatsApp: intención de CREAR TRANSACCIÓN MANUAL (${manualTxnIntent.type}) detectada de ${from}.`);

    // Mensaje tipo "registrar gasto"/"quiero registrar un ingreso" sin
    // ningún monto pegado: ni vale la pena llamar a Gemini (no hay nada que
    // extraer todavía), se pide el monto directo con un mensaje amigable y
    // específico según el tipo.
    if (extractAmount(normalized) === undefined) {
      const noun = manualTxnIntent.type === "INCOME" ? "ingreso" : "gasto";
      const example =
        manualTxnIntent.type === "INCOME"
          ? '"me depositaron 100 soles de mi papá" o "anotar ingreso de 50 soles"'
          : '"gasté 20 soles en el grifo" o "anotar gasto de 15 soles en almuerzo"';
      console.log(`WhatsApp: pedido de ${noun} sin monto, pidiendo el detalle antes de llamar a Gemini.`);
      await sendTextMessage(
        from,
        `¡Claro! 💸 Para registrar el ${noun}, cuéntame el *monto* y en *qué fue* (o quién te pagó). Por ejemplo: ${example}.`
      );
      return;
    }

    const categoriesForManual = await getCategories(user.id, manualTxnIntent.type === "INCOME" ? "INCOME" : "EXPENSE");
    const categoryNamesForManual = categoriesForManual.map((c) => c.name);

    let extractedManual;
    try {
      extractedManual = await extractManualTransactionFromText(text, categoryNamesForManual);
    } catch (err) {
      console.error("Error extrayendo transacción manual con Gemini:", err);
      await sendTextMessage(
        from,
        'No pude leer los datos de ese movimiento. ¿Puedes intentar de nuevo? Por ejemplo: "anotar gasto de 20 soles en almuerzo".'
      );
      return;
    }

    if (!extractedManual.isValidCommand || !extractedManual.amount) {
      await sendTextMessage(
        from,
        'No encontré el monto del movimiento. Decime algo como "anotar gasto de 20 soles en almuerzo" o "anotar ingreso de 100 soles de mi papá".'
      );
      return;
    }

    // Reglas del usuario > sugerencia de Gemini > sin categoría.
    const activeRulesForManual = await prisma.categoryRule.findMany({
      where: { userId: user.id, isActive: true },
      include: { category: { select: { id: true, name: true } } },
      orderBy: RULE_ORDER_BY,
    });
    let manualCategory: { id: string; name: string } | undefined;
    for (const rule of activeRulesForManual) {
      if (transactionMatchesRule(rule, { merchant: extractedManual.merchant ?? null, amount: extractedManual.amount })) {
        manualCategory = rule.category;
        break;
      }
    }
    if (!manualCategory && extractedManual.suggestedCategory) {
      manualCategory = categoriesForManual.find((c) => normalizeText(c.name) === normalizeText(extractedManual!.suggestedCategory!));
    }

    const createdManual = await prisma.transaction.create({
      data: {
        userId: user.id,
        type: manualTxnIntent.type,
        amount: extractedManual.amount,
        currency: extractedManual.currency ?? "PEN",
        merchant: extractedManual.merchant,
        description: extractedManual.description,
        categoryId: manualCategory?.id,
        source: "WHATSAPP_MANUAL",
        status: "PENDING_CONFIRMATION",
        occurredAt: new Date(),
      },
    });

    console.log(
      `WhatsApp: transacción manual creada -> ${createdManual.id} (${manualTxnIntent.type}, ${createdManual.currency} ${extractedManual.amount}, categoría: ${manualCategory?.name ?? "ninguna"})`
    );
    await notifyPendingTransaction(
      { ...createdManual, category: manualCategory ? { name: manualCategory.name } : null },
      user.phoneNumber,
      petLabel
    );
    return;
  }

  // 0.1) Intención de RESUMEN DE PENDIENTES — TODAS las PENDING_CONFIRMATION
  // del usuario, sin filtro de fecha ni comercio. Se chequea ANTES que el
  // resumen normal y que la consulta por categoría porque una frase como
  // "resumen de pendientes" también calza con ambos ("resumen de", o
  // "pendientes" mal interpretado como categoría), y esta es más específica.
  //
  // También arranca desde cero (página 1) si el mensaje pide "ver los
  // demás"/"el resto" pero NO hay una ventana de PendingReviewFollowUp
  // activa (nunca vio una lista, o ya expiró el TTL) — sin esto, ese
  // mensaje caía al fallback genérico de identificación de transacción. Si
  // SÍ hay una ventana activa, esta condición es false a propósito (el
  // peek no la consume) para que la maneje la paginación real más abajo
  // (0.35/0.36, bloque "pending_review").
  const peekedFollowUp = followUpByUserId.get(user.id);
  const hasActivePendingReviewFollowUp =
    !!peekedFollowUp && peekedFollowUp.context.type === "pending_review" && Date.now() - peekedFollowUp.createdAt <= FOLLOWUP_TTL_MS;

  if (detectPendingSummaryIntent(normalized) || (wantsMorePendingColdStart(normalized) && !hasActivePendingReviewFollowUp)) {
    console.log(`WhatsApp: intención de RESUMEN DE PENDIENTES detectada de ${from}.`);
    const allPending = await findAllPendingConfirmation(user.id);

    if (allPending.length === 0) {
      await sendTextMessage(from, "No tienes nada pendiente por confirmar ahora mismo. 👍");
      return;
    }

    await sendTextMessage(from, buildPendingSummaryReply(allPending));
    followUpByUserId.set(user.id, {
      createdAt: Date.now(),
      context: {
        type: "pending_review",
        transactionIds: allPending.map((p) => p.id),
        shownCount: Math.min(allPending.length, PENDING_SUMMARY_DISPLAY_LIMIT),
      },
    });
    return;
  }

  // 0.15) Consulta de detalle por CATEGORÍA — otra intención nueva de solo
  // lectura. Ya pasó la detección de CREAR REGLA, así que un mensaje como
  // "todo gasto en Taxi va a Movimientos financieros" no llega hasta acá.
  // Se chequea ANTES que el resumen general (0.2) porque comparten
  // vocabulario ("cuánto gasté en X" también contiene "cuanto gaste", una
  // de las SUMMARY_INTENT_PHRASES) — si X resuelve a una categoría real,
  // gana esta consulta más específica; si no, sigue el flujo normal.
  const categoriesForQuery = await getCategories(user.id);
  const categoryQuery = extractCategoryQuery(normalized, categoriesForQuery);
  if (categoryQuery) {
    const { category, dateRange } = categoryQuery;
    console.log(`WhatsApp: intención de CONSULTA POR CATEGORÍA detectada de ${from} ("${category.name}", período: ${dateRange.label}).`);
    const categoryMatches = await findConfirmedByCategory(user.id, category.id, dateRange);
    await sendTextMessage(from, buildCategoryQueryReply(category, categoryMatches, dateRange));

    if (categoryMatches.length > 0) {
      followUpByUserId.set(user.id, {
        createdAt: Date.now(),
        context: { type: "category_query", categoryName: category.name, transactionIds: categoryMatches.map((m) => m.id) },
      });
    }
    return;
  }

  // 0.17) Comando manual de prueba del REPORTE SEMANAL (imagen) — se chequea
  // ANTES que el resumen general (0.2) por el mismo motivo que la consulta
  // por categoría: "resumen semanal" también contiene "resumen", una de las
  // SUMMARY_INTENT_PHRASES. Deliberadamente no espera al cron del domingo
  // 8pm para poder probarlo en cualquier momento.
  if (detectWeeklyReportIntent(normalized)) {
    console.log(`WhatsApp: pedido manual de REPORTE SEMANAL de ${from}.`);
    if (isWebChannel()) {
      await sendTextMessage(
        from,
        "El reporte semanal te llega por WhatsApp cada domingo. Mientras tanto, el detalle de tu semana está en *Inicio* del dashboard."
      );
      return;
    }
    const weekStart = currentWeekStart();
    await sendWeeklyReportToUser(user, weekStart, new Date());
    return;
  }

  // 0.2) Intención de RESUMEN/CONSULTA general — es una intención completamente
  // distinta (de solo lectura) a confirmar/rechazar/identificar un
  // movimiento puntual, así que se resuelve antes que cualquier otra cosa
  // y no toca ningún estado de desambiguación pendiente.
  if (detectSummaryIntent(normalized)) {
    // Pedido AMBIGUO ("resumen" a secas, sin día/semana/mes): en vez de
    // asumir "hoy" en silencio, se pregunta qué período quiere y se recuerda
    // el tipo (gasto/ingreso) para cuando responda solo con el período.
    if (!hasExplicitSummaryPeriod(normalized)) {
      const summaryType = detectSummaryType(normalized);
      console.log(`WhatsApp: intención de RESUMEN (${summaryType}) detectada de ${from}, pero sin período explícito — se pregunta.`);
      await sendTextMessage(from, buildSummaryPeriodPrompt(summaryType));
      followUpByUserId.set(user.id, { createdAt: Date.now(), context: { type: "awaiting_summary_period", summaryType } });
      return;
    }

    console.log(`WhatsApp: intención de RESUMEN detectada de ${from}.`);
    const reply = await buildSummaryReply(user.id, normalized, user.name);
    await sendLongTextMessage(from, reply);
    return;
  }

  // 0.3) Consulta de detalle de gastos hacia un comercio puntual — otra
  // intención nueva de solo lectura, se resuelve antes de tocar cualquier
  // estado pendiente. Va después de la detección de CREAR REGLA y de la
  // consulta por categoría porque comparten conectores ("gastos en X").
  const merchantQuery = extractMerchantQuery(normalized);
  if (merchantQuery) {
    const { merchant: merchantQueryFragment, dateRange } = merchantQuery;
    console.log(
      `WhatsApp: intención de CONSULTA POR COMERCIO detectada de ${from} ("${merchantQueryFragment}"${dateRange ? `, período: ${dateRange.label}` : ""}).`
    );
    const { confirmed: confirmedMatches, pending: pendingMatches } = await findConfirmedByMerchant(
      user.id,
      merchantQueryFragment,
      dateRange
    );

    if (confirmedMatches.length === 0 && pendingMatches.length === 0) {
      const periodSuffix = dateRange ? ` en ${dateRange.label}` : "";
      await sendTextMessage(from, `No encontré gastos hacia *${capitalize(merchantQueryFragment)}*${periodSuffix}.`);
      return;
    }

    const { reply, displayMerchant, shownCount } = buildMerchantQueryReply(
      merchantQueryFragment,
      confirmedMatches,
      pendingMatches,
      dateRange
    );
    await sendTextMessage(from, reply);

    followUpByUserId.set(user.id, {
      createdAt: Date.now(),
      context: {
        type: "merchant_query",
        merchant: displayMerchant,
        transactionIds: confirmedMatches.map((m) => m.id),
        shownCount,
      },
    });
    return;
  }

  // 0.35) ¿Estábamos esperando una respuesta de seguimiento a una consulta
  // por comercio/categoría (Parte 1/2), a la pregunta de aplicar una regla
  // nueva retroactivamente (Parte 3), o a la revisión de pendientes? Esto
  // se resuelve ANTES que el swipe-reply (context.id, ver 0.4 más abajo) a
  // propósito: si el bot le hizo una pregunta directa al usuario y está
  // esperando esa respuesta puntual, esa pregunta pendiente tiene prioridad
  // sobre cualquier otra señal — incluido un context.id que, si no
  // corresponde a ninguna transacción (típico: el mensaje que citó no era
  // una notificación de transacción sino un mensaje suelto de consulta),
  // antes dejaba caer el flujo hasta el fallback genérico y terminaba
  // confirmando la transacción pendiente más reciente por error (bug real:
  // swipe-reply "sí" a "Alimentación — este mes..." terminó confirmando un
  // gasto de Olga Huaman sin relación alguna). Mismo mecanismo que la
  // desambiguación de abajo (0.36: Map en memoria, TTL, se consume siempre
  // al leer) pero en un Map separado porque la forma de los datos es distinta.
  const followUp = followUpByUserId.get(user.id);
  if (followUp) {
    followUpByUserId.delete(user.id); // se consume siempre; se vuelve a guardar más abajo si aplica
    const followUpExpired = Date.now() - followUp.createdAt > FOLLOWUP_TTL_MS;

    if (!followUpExpired && followUp.context.type === "retroactive_rule") {
      const ctx = followUp.context;
      if (detectConfirmIntent(normalized)) {
        const result = await prisma.transaction.updateMany({
          where: { id: { in: ctx.transactionIds } },
          data: { categoryId: ctx.categoryId },
        });
        const newTotal = await sumConfirmedAllTimeByCurrency(user.id, ctx.categoryId);
        console.log(`WhatsApp: aplicación RETROACTIVA confirmada -> ${result.count} movimiento(s) actualizados a ${ctx.categoryName}.`);
        await sendTextMessage(
          from,
          `✅ Listo, actualicé ${result.count} movimiento${result.count === 1 ? "" : "s"} a *${ctx.categoryName}*. ` +
            `Ahora llevas ${newTotal} en total en esa categoría.`
        );
      } else {
        console.log(`WhatsApp: aplicación RETROACTIVA rechazada, se dejan los ${ctx.transactionIds.length} movimientos existentes tal cual.`);
        await sendTextMessage(from, "Entendido, dejo esos movimientos como están. Solo los nuevos usarán la regla.");
      }
      return;
    }

    if (!followUpExpired && followUp.context.type === "merchant_query") {
      const ctx = followUp.context;

      if (detectCategoryGroupingFollowup(normalized)) {
        const transactions = await prisma.transaction.findMany({
          where: { id: { in: ctx.transactionIds } },
          include: { category: true },
        });
        console.log(`WhatsApp: seguimiento "en qué categoría están" para el comercio "${ctx.merchant}".`);
        await sendTextMessage(from, buildCategoryGroupingReply(ctx.merchant, transactions));
        followUpByUserId.set(user.id, { context: ctx, createdAt: Date.now() }); // se mantiene por si preguntan algo más
        return;
      }

      if (wantsToSeeAllFollowUp(normalized)) {
        if (ctx.transactionIds.length <= ctx.shownCount) {
          await sendTextMessage(from, "Ya te había mostrado todos los que encontré, no hay más.");
          return;
        }
        const remaining = await prisma.transaction.findMany({
          where: { id: { in: ctx.transactionIds.slice(ctx.shownCount) } },
          include: { category: true },
          orderBy: { occurredAt: "desc" },
        });
        console.log(`WhatsApp: seguimiento "muéstralos todos" -> ${remaining.length} movimiento(s) restantes de "${ctx.merchant}".`);
        const lines = [`🔎 *Resto de gastos hacia ${ctx.merchant}*`, ""];
        remaining.forEach((t) => {
          const detail = t.description ? ` — ${t.description}` : "";
          lines.push(`• ${formatTxnDate(t)} · ${formatAmount(t)}${detail}`);
        });
        await sendTextMessage(from, lines.join("\n"));
        return;
      }

      if (declinesFollowUp(normalized)) {
        await sendTextMessage(from, "Listo, cualquier cosa me dices. 👍");
        return;
      }
      // No fue una respuesta de seguimiento reconocible: seguimos el flujo normal de abajo.
    }

    if (!followUpExpired && followUp.context.type === "pending_review") {
      const ctx = followUp.context;

      if (wantsApproveAllPending(normalized)) {
        const stillPending = await prisma.transaction.findMany({
          where: { id: { in: ctx.transactionIds }, status: "PENDING_CONFIRMATION" },
          include: { category: true },
        });
        if (stillPending.length === 0) {
          await sendTextMessage(from, "Esos movimientos ya no están pendientes, no hay nada que aprobar.");
          return;
        }
        await prisma.transaction.updateMany({
          where: { id: { in: stillPending.map((p) => p.id) } },
          data: { status: "CONFIRMED", confirmedAt: new Date() },
        });
        const totalsByType = formatPendingTotalsByType(
          stillPending.map((t) => ({ type: t.type, currency: t.currency, amount: Number(t.amount) }))
        );
        console.log(`WhatsApp: aprobación EN BLOQUE de ${stillPending.length} pendiente(s) -> CONFIRMED.`);
        await sendTextMessage(
          from,
          `✅ Listo, confirmé ${stillPending.length} movimiento${stillPending.length === 1 ? "" : "s"}:\n${totalsByType}`
        );
        return;
      }

      if (wantsReviewOneByOne(normalized)) {
        const firstId = ctx.transactionIds[0];
        const firstPending = await prisma.transaction.findFirst({
          where: { id: firstId, userId: user.id, status: "PENDING_CONFIRMATION" },
          include: { category: true },
        });
        if (!firstPending) {
          await sendTextMessage(from, "Ese movimiento ya no está pendiente.");
          return;
        }
        console.log(`WhatsApp: revisión UNO POR UNO iniciada -> ${firstPending.id}`);
        await notifyPendingTransaction(firstPending, from, petLabel);
        return;
      }

      if (wantsMorePendingFollowUp(normalized)) {
        if (ctx.transactionIds.length <= ctx.shownCount) {
          await sendTextMessage(from, "Ya te había mostrado todos los pendientes, no hay más por ver.");
          return;
        }
        const nextIds = ctx.transactionIds.slice(ctx.shownCount, ctx.shownCount + PENDING_SUMMARY_DISPLAY_LIMIT);
        const [nextBatchUnordered, allPendingNow] = await Promise.all([
          prisma.transaction.findMany({
            where: { id: { in: nextIds }, status: "PENDING_CONFIRMATION" },
            include: { category: true },
          }),
          findAllPendingConfirmation(user.id),
        ]);
        // findMany no respeta el orden del IN — se reordena según nextIds
        // (mismo orden desc por fecha que ya vio el usuario en la lista anterior).
        const orderIndex = new Map(nextIds.map((id, i) => [id, i]));
        const nextBatch = nextBatchUnordered.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));

        if (nextBatch.length === 0) {
          await sendTextMessage(from, "Esos movimientos ya no están pendientes, no hay nada más que mostrar.");
          return;
        }
        console.log(`WhatsApp: seguimiento "mostrar más pendientes" -> ${nextBatch.length} movimiento(s) adicionales.`);
        await sendTextMessage(from, buildPendingSummaryContinuationReply(allPendingNow, nextBatch));
        followUpByUserId.set(user.id, {
          createdAt: Date.now(),
          context: { type: "pending_review", transactionIds: ctx.transactionIds, shownCount: ctx.shownCount + nextIds.length },
        });
        return;
      }

      if (wantsLeavePending(normalized) || declinesFollowUp(normalized)) {
        console.log(`WhatsApp: seguimiento "dejar pendientes" -> no se toca ninguno de los ${ctx.transactionIds.length}.`);
        await sendTextMessage(from, "Sin problema, ahí quedan cuando quieras revisarlos.");
        return;
      }
      // No fue una respuesta de seguimiento reconocible: seguimos el flujo normal de abajo.
    }

    if (!followUpExpired && followUp.context.type === "category_query") {
      const ctx = followUp.context;

      if (wantsToSeeAllFollowUp(normalized)) {
        const transactions = await prisma.transaction.findMany({
          where: { id: { in: ctx.transactionIds } },
          include: { category: true },
          orderBy: { occurredAt: "desc" },
        });
        console.log(`WhatsApp: seguimiento "detállalos" -> ${transactions.length} movimiento(s) de "${ctx.categoryName}".`);
        await sendTextMessage(from, buildCategoryItemizedReply({ name: ctx.categoryName }, transactions));
        return;
      }

      if (declinesFollowUp(normalized)) {
        await sendTextMessage(from, "Listo, cualquier cosa me dices. 👍");
        return;
      }
      // No fue una respuesta de seguimiento reconocible: seguimos el flujo normal de abajo.
    }

    // Se había preguntado "¿resumen de hoy, de la semana o del mes?" (ver
    // 0.2) — si la respuesta trae un período reconocible, se usa junto con
    // el tipo (gasto/ingreso) ya recordado, sin necesitar que el mensaje
    // repita la palabra "resumen"/"gasto"/"ingreso".
    if (!followUpExpired && followUp.context.type === "awaiting_summary_period") {
      const ctx = followUp.context;

      if (hasExplicitSummaryPeriod(normalized)) {
        console.log(`WhatsApp: respuesta al período de RESUMEN (${ctx.summaryType}) de ${from} -> "${normalized}".`);
        const reply = await buildSummaryReply(user.id, normalized, user.name, ctx.summaryType);
        await sendLongTextMessage(from, reply);
        return;
      }

      if (declinesFollowUp(normalized)) {
        await sendTextMessage(from, "Listo, cualquier cosa me dices. 👍");
        return;
      }
      // No fue un período reconocible: seguimos el flujo normal de abajo (puede ser otro pedido completamente distinto).
    }
  }

  // 0.36) ¿Estábamos esperando una respuesta puntual (desambiguación o
  // confirmación explícita) sobre una transacción ya identificada? Mismo
  // principio que 0.35: una pregunta pendiente del bot gana sobre el
  // swipe-reply si el context.id no aporta nada más específico.
  const state = disambiguationByUserId.get(user.id);
  if (state) {
    disambiguationByUserId.delete(user.id); // se consume siempre; si hace falta, se vuelve a crear más abajo
    const expired = Date.now() - state.createdAt > DISAMBIGUATION_TTL_MS;

    if (expired) {
      console.log("WhatsApp: había un estado pendiente pero expiró (TTL), se descarta.");
    } else if (state.transactionIds.length === 1) {
      // Un solo candidato: esperábamos sí/no/categoría explícitos para ESTA transacción
      // (o, si la intención guardada es "delete", un sí/no puntual para confirmar el borrado).
      // No filtramos por status acá: la transacción puede estar en cualquiera de los tres
      // (PENDING_CONFIRMATION, CONFIRMED o REJECTED) según qué la haya generado.
      const pending = await prisma.transaction.findFirst({
        where: { id: state.transactionIds[0], userId: user.id },
        include: { category: true },
      });
      let discardState = false; // la pregunta pendiente quedó vieja: se ignora y se procesa el mensaje como nuevo
      if (pending) {
        if (state.intent?.action === "delete") {
          if (pending.status !== "CONFIRMED" || pending.deletedAt) {
            console.log(`WhatsApp: se pidió confirmar eliminación de ${pending.id}, pero ya no aplica (status ${pending.status}, deletedAt ${pending.deletedAt}).`);
            await sendTextMessage(from, "Ese movimiento ya cambió de estado, no hay nada que eliminar.");
            return;
          }
          if (isPlainYes(normalized)) {
            console.log(`WhatsApp: confirmación de ELIMINACIÓN recibida -> borrando transacción ${pending.id}`);
            await deleteConfirmedTransaction(pending, from);
            return;
          } else if (isPlainNo(normalized)) {
            console.log(`WhatsApp: no se confirmó la eliminación de ${pending.id}, se cancela.`);
            await sendTextMessage(from, "No se eliminó nada. El gasto sigue registrado.");
            return;
          }
          console.log(`WhatsApp: la respuesta no es un sí/no a "¿eliminar?" (${pending.id}); se descarta la pregunta y se procesa como mensaje nuevo.`);
          discardState = true;
        }
        if (!discardState && state.intent?.action === "restore") {
          if (!pending.deletedAt) {
            console.log(`WhatsApp: se pidió confirmar restauración de ${pending.id}, pero ya no está eliminado.`);
            await sendTextMessage(from, "Ese movimiento ya está activo, no hay nada que restaurar.");
            return;
          }
          if (isPlainYes(normalized) || (detectConfirmWordIntent(normalized) && !isPlainNo(normalized) && /^(si|sí)\b/.test(normalized.trim()))) {
            // La categoría puede haberse mencionado en el mensaje original que
            // disparó la restauración (state.intent.category) o recién ahora,
            // en esta confirmación (ej. "sí, pero en transporte") — esta última gana.
            const categories = await getCategories(user.id);
            const matchedCategory = resolveCategoryFromText(normalized, categories);
            console.log(`WhatsApp: confirmación de RESTAURACIÓN recibida -> restaurando transacción ${pending.id}`);
            await restoreDeletedTransaction(pending, from, matchedCategory ?? state.intent.category);
            return;
          } else if (isPlainNo(normalized)) {
            console.log(`WhatsApp: no se confirmó la restauración de ${pending.id}, se cancela.`);
            await sendTextMessage(from, "No se restauró nada.");
            return;
          }
          console.log(`WhatsApp: la respuesta no es un sí/no a "¿restaurar?" (${pending.id}); se descarta la pregunta y se procesa como mensaje nuevo.`);
          discardState = true;
        }
        if (!discardState) {
          console.log(`WhatsApp: resolviendo confirmación explícita pendiente -> transacción ${pending.id}`);
          await handleFreeformDecision(pending, user.id, from, normalized, petLabel, text);
          return;
        }
      }
      if (!pending) console.log(`WhatsApp: la transacción del estado pendiente ya no existe.`);
    } else {
      const choice = /^\d+$/.test(normalized) ? parseInt(normalized, 10) : null;
      if (choice && choice >= 1 && choice <= state.transactionIds.length) {
        const chosenId = state.transactionIds[choice - 1];
        const pending = await prisma.transaction.findFirst({
          where: { id: chosenId, userId: user.id },
          include: { category: true },
        });
        if (pending) {
          if (state.intent) {
            console.log(
              `WhatsApp: desambiguación resuelta -> opción ${choice} -> transacción ${pending.id}, ` +
                `aplicando intención guardada (${state.intent.action}).`
            );
            await applyResolvedIntent(pending, user.id, from, state.intent, petLabel);
          } else {
            console.log(
              `WhatsApp: desambiguación resuelta -> opción ${choice} -> transacción ${pending.id}, ` +
                `sin intención clara, pidiendo confirmación explícita.`
            );
            disambiguationByUserId.set(user.id, { transactionIds: [pending.id], intent: null, createdAt: Date.now() });
            await sendTextMessage(from, buildConfirmPrompt(pending));
          }
          return;
        }
        console.log("WhatsApp: eligió una opción de la desambiguación, pero esa transacción ya no está en el status esperado.");
      } else {
        console.log("WhatsApp: había una desambiguación pendiente pero la respuesta no fue un número válido, se descarta.");
      }
    }
  }

  // 0.4) Swipe-reply (context.id) a la notificación de una transacción, sin
  // importar su status actual. Se evalúa DESPUÉS de 0.35/0.36 a propósito:
  // si no había ninguna pregunta pendiente esperando respuesta, el
  // context.id es la señal más fuerte de a cuál transacción se refiere el
  // usuario, más fuerte que cualquier identificación por texto (monto/
  // nombre/fecha) de los pasos de abajo.
  //
  // `contextIdFailedToResolve` (declarada afuera del if para que el paso 2
  // la vea) marca el caso en que SÍ llegó un context.id pero no coincidió
  // con ninguna transacción (típico: la notificación original nunca guardó
  // su lastNotificationMessageId, o es muy vieja). Es una señal fuerte de
  // que el usuario quiso responder a una transacción PUNTUAL y específica
  // — el paso 2 (fallback final) la usa para NO adivinar "la más reciente"
  // a ciegas en ese caso, en vez de eso pide que aclare. Bug real que esto
  // corrige: swipe-reply a "Oscar Saavedra C" (sin lastNotificationMessageId
  // guardado) con el texto "anotar en yape plin" — sin nombre de comercio en
  // el texto, cayó al fallback ciego y confirmó "Olga Huaman" (otra
  // transacción, la más reciente por 7 segundos) con la categoría
  // mencionada, sin relación alguna con lo que el usuario quiso decir.
  let contextIdFailedToResolve = false;
  if (contextMessageId) {
    let byContext = await prisma.transaction.findFirst({
      where: contextMessageId.startsWith("web:txn:")
        ? { userId: user.id, id: contextMessageId.slice("web:txn:".length) }
        : { userId: user.id, lastNotificationMessageId: contextMessageId },
      include: { category: true },
    });
    // Respuesta a un mensaje del bot que no es la notificación original
    // ("ya lo guardó", "Listo", aviso de registro automático…): buscamos a qué
    // movimiento se asoció ese mensaje cuando lo enviamos.
    if (!byContext && !contextMessageId.startsWith("web:txn:")) {
      const linkedTxnId = await findTxnIdForMessage(contextMessageId);
      if (linkedTxnId) {
        byContext = await prisma.transaction.findFirst({
          where: { userId: user.id, id: linkedTxnId },
          include: { category: true },
        });
      }
    }

    if (byContext) {
      console.log(
        `WhatsApp: match EXACTO por context.id (${contextMessageId}) -> transacción ${byContext.id} (status actual: ${byContext.status})`
      );

      // "nota: gaseosa" (o "borrar nota") respondiendo a un movimiento: guarda la nota libre.
      const noteMatch = text.trim().match(/^(?:nota|detalle|etiqueta)\s*[:\-]\s*([\s\S]{1,200})$/i);
      const clearNote = /^(?:borrar|quitar|eliminar)\s+(?:la\s+)?nota$/i.test(text.trim());
      if (noteMatch || clearNote) {
        setCurrentTxn(byContext.id);
        const note = clearNote ? null : noteMatch![1].trim();
        await prisma.transaction.update({ where: { id: byContext.id }, data: { note } });
        const who = byContext.merchant || byContext.description || "el movimiento";
        await sendTextMessage(
          from,
          note ? `📝 *Nota guardada* en ${who}: «${note}»` : `📝 Nota borrada de ${who}.`
        );
        return;
      }

      if (byContext.status === "PENDING_CONFIRMATION") {
        await handleFreeformDecision(byContext, user.id, from, normalized, petLabel, text);
        return;
      }

      if ((byContext.status === "CONFIRMED" || byContext.status === "AUTO_CONFIRMED") && byContext.deletedAt) {
        // Ya fue eliminado (soft-delete): ofrecemos restaurarlo, no eliminarlo de nuevo.
        const categories = await getCategories(user.id);
        const matchedCategory = resolveCategoryFromText(normalized, categories);

        if (detectConfirmIntent(normalized)) {
          console.log(`WhatsApp: swipe-reply a CONFIRMED-eliminado + intención RESTAURAR -> ${byContext.id}`);
          await restoreDeletedTransaction(byContext, from, matchedCategory ?? undefined);
          return;
        }
        disambiguationByUserId.set(user.id, {
          transactionIds: [byContext.id],
          intent: { action: "restore", category: matchedCategory ?? undefined },
          createdAt: Date.now(),
        });
        console.log(`WhatsApp: swipe-reply a CONFIRMED-eliminado sin intención clara -> ${byContext.id}, preguntando si restaurar.`);
        await sendTextMessage(from, buildRestorePrompt(byContext));
        return;
      }

      if (byContext.status === "CONFIRMED" || byContext.status === "AUTO_CONFIRMED") {
        if (detectDeleteConfirmedIntent(normalized)) {
          disambiguationByUserId.set(user.id, {
            transactionIds: [byContext.id],
            intent: { action: "delete" },
            createdAt: Date.now(),
          });
          console.log(`WhatsApp: swipe-reply a CONFIRMED + intención ELIMINAR -> ${byContext.id}, pidiendo confirmación explícita.`);
          await sendTextMessage(from, buildDeleteConfirmPrompt(byContext));
          return;
        }

        // No es "eliminar" — ¿el mensaje menciona una categoría real? Si sí,
        // la intención es RECATEGORIZAR esta transacción puntual (identificada
        // por context.id, no hace falta buscarla por detalles). Se aplica
        // directo, sin pedir confirmación extra (no es destructivo). Bug real
        // que esto corrige: swipe-reply a una notificación CONFIRMED con
        // "anotar en alimentación" solo ofrecía "¿eliminar?", ignorando que
        // el usuario quiso corregir la categoría.
        const categoriesForRecategorize = await getCategories(user.id);
        const recategorizeTarget = resolveCategoryFromText(normalized, categoriesForRecategorize);
        if (recategorizeTarget) {
          console.log(`WhatsApp: swipe-reply a CONFIRMED + categoría reconocida -> recategorizando ${byContext.id} a ${recategorizeTarget.name}.`);
          await recategorizeConfirmedTransaction(byContext, user.id, from, recategorizeTarget);
          return;
        }

        // "guárdalo en Mascotas" y no existe: ofrecemos crearla (o usar una parecida) y recategorizar.
        const requestedCategoryName = extractRequestedCategoryName(text);
        if (requestedCategoryName) {
          await askAboutNewCategory(user.id, from, requestedCategoryName, byContext.id);
          return;
        }

        disambiguationByUserId.set(user.id, {
          transactionIds: [byContext.id],
          intent: { action: "delete" },
          createdAt: Date.now(),
        });
        console.log(`WhatsApp: swipe-reply a CONFIRMED sin intención clara -> ${byContext.id}, preguntando si eliminar.`);
        await sendTextMessage(from, buildAlreadyConfirmedPrompt(byContext));
        return;
      }

      if (byContext.status === "REJECTED") {
        if (detectConfirmIntent(normalized)) {
          const categories = await getCategories(user.id);
          const matchedCategory = resolveCategoryFromText(normalized, categories);
          console.log(`WhatsApp: swipe-reply a REJECTED + intención CONFIRMAR -> revirtiendo ${byContext.id} a CONFIRMED.`);
          const reply = await confirmTransaction(byContext, user.id, petLabel, matchedCategory ?? undefined);
          await sendTextMessage(from, reply);
          return;
        }
        disambiguationByUserId.set(user.id, { transactionIds: [byContext.id], intent: null, createdAt: Date.now() });
        console.log(`WhatsApp: swipe-reply a REJECTED sin intención clara -> ${byContext.id}, preguntando si anotar.`);
        await sendTextMessage(from, buildAlreadyRejectedPrompt(byContext));
        return;
      }

      // AUTO_CONFIRMED u otro status: no hay una acción obvia definida todavía, no asumimos.
      console.log(`WhatsApp: swipe-reply a transacción ${byContext.id} con status ${byContext.status}, sin manejo específico.`);
    } else {
      contextIdFailedToResolve = true;
      console.log(`WhatsApp: llegó context.id (${contextMessageId}) pero no coincide con ninguna transacción; sigue el flujo normal.`);
    }
  }

  // 0.5) Intención de ELIMINAR un gasto ya CONFIRMED — también es una
  // intención nueva y deliberada, así que se resuelve antes de tocar
  // cualquier estado de desambiguación viejo que pudiera haber quedado
  // colgado de otra conversación.
  if (detectDeleteConfirmedIntent(normalized)) {
    console.log(`WhatsApp: intención de ELIMINAR un gasto confirmado, de ${from}.`);
    const deleteQuery = extractDetailQuery(normalized);
    const deleteMatches = await findTransactionsByDetails(user.id, deleteQuery, "CONFIRMED");

    if (deleteMatches.length === 0) {
      await sendTextMessage(from, "No encontré ningún gasto confirmado que coincida con esos detalles.");
      return;
    }

    if (deleteMatches.length === 1) {
      const target = deleteMatches[0];
      disambiguationByUserId.set(user.id, {
        transactionIds: [target.id],
        intent: { action: "delete" },
        createdAt: Date.now(),
      });
      console.log(`WhatsApp: match único para ELIMINAR -> transacción ${target.id}, pidiendo confirmación explícita.`);
      await sendTextMessage(from, buildDeleteConfirmPrompt(target));
      return;
    }

    disambiguationByUserId.set(user.id, {
      transactionIds: deleteMatches.map((m) => m.id),
      intent: { action: "delete" },
      createdAt: Date.now(),
    });
    console.log(`WhatsApp: búsqueda para ELIMINAR dio ${deleteMatches.length} resultados ambiguos.`);
    await sendTextMessage(from, buildDisambiguationMessage(deleteMatches));
    return;
  }

  // 0.55) Intención de RECATEGORIZAR un gasto ya CONFIRMED, identificado
  // por detalles (ej. "cambia el gasto de Oscar Saavedra a Yape/Plin").
  // Antes NO existía ningún camino para esto — un gasto ya confirmado no
  // aparece en la búsqueda de PENDING_CONFIRMATION (paso 1 de abajo), así
  // que este tipo de mensaje caía derecho al fallback final y terminaba
  // "confirmando" ciegamente la pendiente más reciente (bug real: "cambia
  // el gasto de Oscar Saavedra a Yape/Plin" terminó confirmando "Olga
  // Huaman", sin relación alguna). No es destructivo (no pierde datos como
  // eliminar), así que un match único se aplica directo.
  if (detectRecategorizeIntent(normalized)) {
    console.log(`WhatsApp: intención de RECATEGORIZAR un gasto confirmado, de ${from}.`);
    const categories = await getCategories(user.id);
    const targetCategory = resolveRuleTargetCategory(normalized, categories);

    if (!targetCategory) {
      await sendTextMessage(
        from,
        'No entendí a qué categoría quieres moverlo. Decime algo como "cambia el gasto de Burger King a Alimentación".'
      );
      return;
    }

    const identificationText = extractRecategorizeIdentificationText(normalized);
    const recategorizeQuery = extractDetailQuery(identificationText);
    const recategorizeMatches = await findTransactionsByDetails(user.id, recategorizeQuery, "CONFIRMED");

    if (recategorizeMatches.length === 0) {
      await sendTextMessage(from, "No encontré ningún gasto confirmado que coincida con esos detalles.");
      return;
    }

    if (recategorizeMatches.length === 1) {
      console.log(`WhatsApp: match único para RECATEGORIZAR -> transacción ${recategorizeMatches[0].id} -> ${targetCategory.name}`);
      await recategorizeConfirmedTransaction(recategorizeMatches[0], user.id, from, targetCategory);
      return;
    }

    disambiguationByUserId.set(user.id, {
      transactionIds: recategorizeMatches.map((m) => m.id),
      intent: { action: "recategorize", category: targetCategory },
      createdAt: Date.now(),
    });
    console.log(`WhatsApp: búsqueda para RECATEGORIZAR dio ${recategorizeMatches.length} resultados ambiguos.`);
    await sendTextMessage(from, buildDisambiguationMessage(recategorizeMatches));
    return;
  }

  // 1) Búsqueda por detalles (monto/nombre/fecha) entre las PENDING_CONFIRMATION.
  const detailQuery = extractDetailQuery(normalized);
  const matches = await findTransactionsByDetails(user.id, detailQuery, "PENDING_CONFIRMATION");

  if (matches.length === 1) {
    const pending = matches[0];

    if (detectRejectIntent(normalized)) {
      console.log(`WhatsApp: match por DETALLES + intención RECHAZAR -> transacción ${pending.id}`);
      await applyResolvedIntent(pending, user.id, from, { action: "reject" }, petLabel);
      return;
    }

    if (hasStrongDetailSignal(detailQuery)) {
      const categories = await getCategories(user.id);
      const matchedCategory = resolveCategoryFromText(normalized, categories);
      console.log(
        `WhatsApp: match por DETALLES + intención CONFIRMAR (monto/fecha específicos, por defecto) -> transacción ${pending.id}`
      );
      await applyResolvedIntent(pending, user.id, from, { action: "confirm", category: matchedCategory ?? undefined }, petLabel);
      return;
    }

    // Solo un nombre suelto, sin verbo ni monto/fecha: no asumimos, pedimos confirmación explícita.
    console.log(`WhatsApp: match por DETALLES (solo nombre) -> transacción ${pending.id}, pidiendo confirmación explícita.`);
    disambiguationByUserId.set(user.id, { transactionIds: [pending.id], intent: null, createdAt: Date.now() });
    await sendTextMessage(from, buildConfirmPrompt(pending));
    return;
  }

  if (matches.length > 1) {
    const isReject = detectRejectIntent(normalized);
    let intent: ResolvedIntent | null = null;
    if (isReject) {
      intent = { action: "reject" };
    } else if (hasStrongDetailSignal(detailQuery)) {
      const categories = await getCategories(user.id);
      const matchedCategory = resolveCategoryFromText(normalized, categories);
      intent = { action: "confirm", category: matchedCategory ?? undefined };
    }

    disambiguationByUserId.set(user.id, { transactionIds: matches.map((m) => m.id), intent, createdAt: Date.now() });
    console.log(
      `WhatsApp: búsqueda por detalles dio ${matches.length} resultados ambiguos ` +
        `(intención detectada: ${intent?.action ?? "ninguna"}), pidiendo aclaración.`
    );
    await sendTextMessage(from, buildDisambiguationMessage(matches));
    return;
  }

  // 1.5) Nada pendiente coincidió, pero el mensaje suena a "sí, anótalo" con
  // detalles (monto/nombre/fecha): puede que se refiera a restaurar un gasto
  // CONFIRMED que ya está eliminado, para cuando el usuario no tiene a mano
  // el mensaje original para hacer swipe-reply.
  if (detectConfirmIntent(normalized)) {
    const deletedMatches = await findTransactionsByDetails(user.id, detailQuery, "CONFIRMED", { onlyDeleted: true });

    if (deletedMatches.length === 1) {
      const categories = await getCategories(user.id);
      const matchedCategory = resolveCategoryFromText(normalized, categories);
      console.log(`WhatsApp: match por DETALLES entre eliminados + intención RESTAURAR -> ${deletedMatches[0].id}`);
      await applyResolvedIntent(deletedMatches[0], user.id, from, { action: "restore", category: matchedCategory ?? undefined }, petLabel);
      return;
    }
    if (deletedMatches.length > 1) {
      const categories = await getCategories(user.id);
      const matchedCategory = resolveCategoryFromText(normalized, categories);
      disambiguationByUserId.set(user.id, {
        transactionIds: deletedMatches.map((m) => m.id),
        intent: { action: "restore", category: matchedCategory ?? undefined },
        createdAt: Date.now(),
      });
      console.log(`WhatsApp: búsqueda entre eliminados dio ${deletedMatches.length} resultados ambiguos, pidiendo aclaración.`);
      await sendTextMessage(from, buildDisambiguationMessage(deletedMatches));
      return;
    }
    // 0 resultados entre eliminados: seguimos al flujo normal.
  }

  // 2) Sin match por detalles ni por restauración: fallback a la
  // PENDING_CONFIRMATION más reciente — PERO solo si el mensaje llegó sin
  // ningún context.id, o sea, sin ninguna señal de que el usuario quiso
  // responder a una transacción puntual. Si SÍ llegó un context.id y no
  // resolvió a nada (contextIdFailedToResolve, ver 0.4), asumir "la más
  // reciente" es adivinar a ciegas — puede ser cualquier otra transacción
  // sin relación (bug real: así se confirmó "Olga Huaman" en vez de "Oscar
  // Saavedra C", solo porque createdAt le ganaba por 7 segundos). En ese
  // caso se pide aclarar en vez de asumir.
  if (contextIdFailedToResolve) {
    console.log("WhatsApp: context.id no resolvió a ninguna transacción y no hay más pistas en el texto — se pide aclarar en vez de adivinar.");
    await sendTextMessage(
      from,
      "No logré identificar a qué movimiento te referías (puede que la notificación original ya sea muy antigua). " +
        "¿Me dices el monto o el comercio para encontrarlo?"
    );
    return;
  }

  const allPendingForFallback = await prisma.transaction.findMany({
    where: { userId: user.id, status: "PENDING_CONFIRMATION" },
    orderBy: { createdAt: "desc" },
    include: { category: true },
  });

  if (allPendingForFallback.length === 0) {
    await sendTextMessage(
      from,
      CONFIRM_WORDS.has(normalized)
        ? "No tienes ninguna transacción pendiente de confirmar por ahora."
        : NOT_UNDERSTOOD_MESSAGE
    );
    return;
  }

  if (allPendingForFallback.length === 1) {
    // Con una sola pendiente no hay nada que adivinar: cualquier señal en
    // el texto (sí/no/categoría mencionada) solo puede referirse a ESA.
    console.log(`WhatsApp: FALLBACK (sin context.id ni detalles útiles) -> única pendiente ${allPendingForFallback[0].id}`);
    await handleFreeformDecision(allPendingForFallback[0], user.id, from, normalized, petLabel, text);
    return;
  }

  // Hay VARIAS pendientes y ninguna otra señal (comercio/monto/fecha/
  // categoría con nombre) las distinguió: acá sí sería adivinar a ciegas
  // cuál de todas quiso decir el usuario. Por eso este último recurso solo
  // actúa cuando el mensaje es EXACTAMENTE una confirmación simple ("sí"),
  // que es el caso ya establecido de tocar el botón/notificación más
  // reciente sin más contexto — cualquier otra cosa (nombres mal escritos,
  // categorías sueltas, texto random) pide aclaración en vez de asumir.
  // Bug real que esto corrige: "cambia el gasto de Oscar Saavedra a
  // Yape/Plin" (con Oscar ya CONFIRMED, fuera del pool de pendientes)
  // terminaba "confirmando" a ciegas otra pendiente no relacionada, solo
  // porque el texto mencionaba una categoría real.
  if (!CONFIRM_WORDS.has(normalized)) {
    console.log(`WhatsApp: FALLBACK con ${allPendingForFallback.length} pendientes y mensaje no reconocido ("${normalized}") — se pide aclarar en vez de adivinar.`);
    await sendTextMessage(
      from,
      NOT_UNDERSTOOD_MESSAGE
    );
    return;
  }

  const mostRecentPending = allPendingForFallback[0];
  console.log(`WhatsApp: FALLBACK (confirmación simple, varias pendientes) -> se usa la más reciente ${mostRecentPending.id}`);
  await handleFreeformDecision(mostRecentPending, user.id, from, normalized, petLabel, text);
}

/**
 * Fase 4: el usuario reenvió por WhatsApp una captura de pantalla de una
 * transferencia/Yape/Plin. La lee con Gemini Vision y, si es una captura
 * válida, guarda lo extraído en pendingImageByUserId y pregunta siempre con
 * botones si es GASTO/TRASPASO/INGRESO — nunca se lo pedimos adivinar a
 * Gemini, porque una captura de transferencia es ambigua por naturaleza
 * (puede ser a un tercero o entre cuentas propias del mismo usuario). Se
 * llama desde POST /webhook cuando message.type === "image".
 */
export async function handleIncomingImage(
  from: string,
  mediaId: string,
  preloaded?: { base64: string; mimeType: string }
): Promise<void> {
  const user = await findUserByWhatsappNumber(from);
  if (!user) {
    console.log(`WhatsApp: imagen de un número no registrado (${from}), se ignora.`);
    return;
  }
  if (await blockedByBilling(user.id, from)) return;

  const media = preloaded ?? (await downloadWhatsappMedia(mediaId));
  if (!media) {
    await sendTextMessage(from, "No pude descargar la imagen que enviaste. ¿Puedes intentar reenviarla?");
    return;
  }

  const categories = await getCategories(user.id);
  const categoryNames = categories.map((c) => c.name);

  let extracted;
  try {
    extracted = await extractTransferFromImage(media.base64, media.mimeType, categoryNames);
  } catch (err) {
    console.error("Error leyendo la captura con Gemini Vision:", err);
    await sendTextMessage(from, "No pude leer los datos de esa imagen. ¿Puedes intentar con otra captura, o contarme el movimiento por texto?");
    return;
  }

  if (!extracted.isTransferScreenshot || !extracted.amount) {
    // No es una transferencia: probamos si es una boleta/ticket. Una boleta
    // siempre es un gasto, así que va directo a "¿Lo anotamos?".
    let receipt;
    try {
      receipt = await extractReceiptFromImage(media.base64, media.mimeType, categoryNames);
    } catch (err) {
      console.error("Error leyendo la boleta con Gemini Vision:", err);
      receipt = null;
    }
    if (receipt?.isReceipt && receipt.total && receipt.total > 0) {
      const merchantName = receipt.merchant || "Compra";
      const currency = receipt.currency ?? "PEN";
      const rules = await resolveExpenseCategoryForImage(user.id, merchantName, receipt.total, receipt.suggestedCategory, categories);
      let occurredAt = receipt.occurredAt ? new Date(receipt.occurredAt) : new Date();
      if (isNaN(occurredAt.getTime())) occurredAt = new Date();
      const created = await prisma.transaction.create({
        data: {
          userId: user.id,
          type: "EXPENSE",
          amount: receipt.total,
          currency,
          merchant: merchantName,
          description: receipt.description || undefined,
          categoryId: rules?.id,
          source: "WHATSAPP_MANUAL",
          status: "PENDING_CONFIRMATION",
          occurredAt,
        },
      });
      console.log(`WhatsApp: boleta leída de ${from} -> ${created.id} (${currency} ${receipt.total}, ${merchantName}, categoría: ${rules?.name ?? "ninguna"})`);
      await sendTextMessage(from, `🧾 Leí la boleta: ${currency} ${fmtNum(receipt.total)} en ${merchantName}.`);
      await notifyPendingTransaction(
        { ...created, category: rules ? { name: rules.name } : null },
        from,
        getPetLabel(user.petType, user.petName)
      );
      return;
    }
    await sendTextMessage(from, "No reconocí esa imagen como una captura de transferencia ni como una boleta — si me equivoco, cuéntame el movimiento por texto.");
    return;
  }

  const pendingEntry: PendingImageClassification = {
    amount: extracted.amount,
    currency: extracted.currency ?? "PEN",
    recipient: extracted.recipient,
    bankOrWallet: extracted.bankOrWallet,
    fee: extracted.fee,
    occurredAt: extracted.occurredAt ? new Date(extracted.occurredAt) : new Date(),
    operationNumber: extracted.operationNumber,
    suggestedCategory: extracted.suggestedCategory,
    createdAt: Date.now(),
  };
  pendingImageByUserId.set(user.id, [...(pendingImageByUserId.get(user.id) ?? []), pendingEntry]);

  const who = extracted.recipient ? ` a ${extracted.recipient}` : "";
  const bank = extracted.bankOrWallet ? ` (${extracted.bankOrWallet})` : "";
  const amountLine = `${extracted.currency ?? "PEN"} ${fmtNum(extracted.amount)}`;

  console.log(`WhatsApp: captura leída de ${from} -> ${amountLine}${who}${bank}, preguntando tipo de movimiento.`);

  const sentId = await sendInteractiveButtons(from, `📸 Leí la captura: ${amountLine}${who}${bank}. ¿Qué tipo de movimiento es?`, [
    { id: BUTTON_ID_IMAGE_EXPENSE, title: "💸 Gasto" },
    { id: BUTTON_ID_IMAGE_TRANSFER, title: "🔄 Traspaso propio" },
    { id: BUTTON_ID_IMAGE_INCOME, title: "💰 Ingreso" },
  ]);
  if (sentId && sentId !== "web") pendingEntry.messageId = sentId;
}

/**
 * Maneja una nota de voz recibida por WhatsApp: la descarga, la transcribe
 * con Gemini, y entrega el texto resultante a handleIncomingMessage —
 * reutilizando TODA la lógica de intenciones que ya existe para mensajes de
 * texto (confirmar/descartar, anotar manual, consultar pendientes, etc.) en
 * vez de duplicarla. Se le muestra al usuario lo que se entendió ("🎤
 * Escuché: ...") antes de procesarlo, para que pueda notar de inmediato si
 * la transcripción salió mal (y reenviar el audio o escribir el mensaje).
 */
export async function handleIncomingAudio(
  from: string,
  mediaId: string,
  contextMessageId?: string | null,
  preloaded?: { base64: string; mimeType: string }
): Promise<void> {
  const user = await findUserByWhatsappNumber(from);
  if (!user) {
    console.log(`WhatsApp: nota de voz de un número no registrado (${from}), se ignora.`);
    return;
  }
  if (await blockedByBilling(user.id, from)) return;

  const media = preloaded ?? (await downloadWhatsappMedia(mediaId));
  if (!media) {
    await sendTextMessage(from, "No pude descargar la nota de voz que enviaste. ¿Puedes intentar reenviarla, o escribir el mensaje?");
    return;
  }

  let transcript: string | null;
  try {
    transcript = await transcribeAudio(media.base64, media.mimeType);
  } catch (err) {
    console.error("Error transcribiendo la nota de voz con Gemini:", err);
    await sendTextMessage(from, "No pude escuchar bien esa nota de voz. ¿Puedes intentar de nuevo, o escribir el mensaje?");
    return;
  }

  if (!transcript) {
    await sendTextMessage(from, "No logré entender nada en esa nota de voz. ¿Puedes intentar de nuevo, o escribir el mensaje?");
    return;
  }

  console.log(`WhatsApp: nota de voz de ${from} transcrita -> "${transcript}"`);
  await sendTextMessage(from, `🎤 Escuché: "${transcript}"`);
  await handleIncomingMessage(from, transcript, contextMessageId);
}

/**
 * Se llama justo después de crear una transacción PENDING_CONFIRMATION
 * (ver src/services/outlookSync.ts), para preguntarle al usuario si la
 * anotamos, con dos botones para responder en un toque. Si el usuario no
 * tiene un número de WhatsApp vinculado, no manda nada (caso normal).
 */
export async function notifyPendingTransaction(
  transaction: Transaction & { category?: { name: string } | null },
  phoneNumber: string | null | undefined,
  petLabel?: PetPersona | null
): Promise<void> {
  if (!phoneNumber) return;

  let messageId: string | undefined;
  // En el chat web no existe la ventana de 24 h de WhatsApp: siempre se responde dentro del chat.
  if (isWebChannel() || (await isWindowOpen(phoneNumber))) {
    messageId = await sendInteractiveButtons(phoneNumber, buildNotificationBody(transaction, petLabel), [
      // En el chat web los botones van ligados a ESTE movimiento (web_ok/web_no:<id>); con varios
      // pendientes, un "no" genérico no sabría a cuál se refiere.
      { id: isWebChannel() ? `web_ok:${transaction.id}` : BUTTON_ID_CONFIRM, title: "✅ Anotar" },
      { id: isWebChannel() ? `web_no:${transaction.id}` : BUTTON_ID_REJECT, title: "🗑️ Descartar" },
    ], { kind: "txn_notification" });
  } else {
    // Ventana de 24 h cerrada: solo se puede enviar la plantilla aprobada (mismos datos y botones).
    beginTxnContext();
    setCurrentTxn(transaction.id);
    messageId = await sendTemplateMessage(
      phoneNumber,
      env.WHATSAPP_TEMPLATE_TXN,
      env.WHATSAPP_TEMPLATE_TXN_LANG,
      [
        transaction.merchant || transaction.description || "Sin nombre",
        formatAmount(transaction),
        transaction.category?.name ?? "Sin categoría",
        formatTxnDate(transaction),
        transaction.bankKey ? formatBankLabel(transaction.bankKey) : "-",
      ],
      { kind: "txn_notification", quickReplyPayloads: [BUTTON_ID_CONFIRM, BUTTON_ID_REJECT] }
    );
  }

  if (messageId) {
    await prisma.transaction.update({
      where: { id: transaction.id },
      data: { lastNotificationMessageId: messageId },
    });
  }
}

function autoRegisteredTitle(petLabel?: PetPersona | null): string {
  return petLabel ? `${petLabel.emoji} ${petLabel.name} registró un movimiento automáticamente` : "✅ Movimiento registrado automáticamente";
}

function buildAutoRegisteredBody(
  transaction: Transaction & { category?: { name: string } | null },
  petLabel?: PetPersona | null
): string {
  const lines = [
    `*${autoRegisteredTitle(petLabel)}*`,
    "",
    `🏪 *Comercio:* ${transaction.merchant || transaction.description || "Sin nombre"}`,
    `💵 *Monto:* ${formatAmount(transaction)}`,
  ];
  if (transaction.category) {
    const icon = CATEGORY_ICON_BY_NAME.get(transaction.category.name) ?? FALLBACK_CATEGORY_ICON;
    lines.push(`${icon} *Categoría:* ${transaction.category.name}`);
  }
  lines.push(`🗓️ *Fecha:* ${formatTxnDate(transaction)}`);
  if (transaction.bankKey) lines.push(`🏛️ *Banco:* ${formatBankLabel(transaction.bankKey)}`);
  lines.push("", "Ya quedó anotado en tu dashboard. 👍");

  return lines.join("\n");
}

/**
 * Aviso informativo (sin botones) cuando el registro automático está activo:
 * el movimiento ya se guardó solo, así que no hay nada que confirmar.
 */
export async function notifyAutoRegisteredTransaction(
  transaction: Transaction & { category?: { name: string } | null },
  phoneNumber: string | null | undefined,
  petLabel?: PetPersona | null
): Promise<void> {
  if (!phoneNumber) return;

  beginTxnContext();
  setCurrentTxn(transaction.id);
  if (isWebChannel() || (await isWindowOpen(phoneNumber))) {
    await sendTextMessage(phoneNumber, buildAutoRegisteredBody(transaction, petLabel), { kind: "txn_notification" });
    return;
  }
  // Ventana de 24 h cerrada: solo una plantilla aprobada puede salir. Sin plantilla configurada, el aviso queda en el chat web.
  if (env.WHATSAPP_TEMPLATE_AUTO_TXN_V3) {
    // v3 (Utilidad): sin encabezado; {{1}} = nombre de la mascota (o "Gastia" si no tiene), sin variables al inicio ni al final.
    await sendTemplateMessage(
      phoneNumber,
      env.WHATSAPP_TEMPLATE_AUTO_TXN_V3,
      env.WHATSAPP_TEMPLATE_AUTO_TXN_LANG,
      [
        petLabel ? `${petLabel.emoji} ${petLabel.name}` : "Gastia",
        transaction.merchant || transaction.description || "Sin nombre",
        formatAmount(transaction),
        transaction.category?.name ?? "Sin categoría",
        formatTxnDate(transaction),
        transaction.bankKey ? formatBankLabel(transaction.bankKey) : "-",
      ],
      { kind: "txn_notification" }
    );
    return;
  }
  if (env.WHATSAPP_TEMPLATE_AUTO_TXN_V2) {
    // v2: encabezado = título (con la mascota si tiene) y el ícono real de la categoría, igual que el mensaje normal.
    const catName = transaction.category?.name ?? "Sin categoría";
    const catIcon = transaction.category ? CATEGORY_ICON_BY_NAME.get(transaction.category.name) ?? FALLBACK_CATEGORY_ICON : FALLBACK_CATEGORY_ICON;
    await sendTemplateMessage(
      phoneNumber,
      env.WHATSAPP_TEMPLATE_AUTO_TXN_V2,
      env.WHATSAPP_TEMPLATE_AUTO_TXN_LANG,
      [
        transaction.merchant || transaction.description || "Sin nombre",
        formatAmount(transaction),
        catIcon,
        catName,
        formatTxnDate(transaction),
        transaction.bankKey ? formatBankLabel(transaction.bankKey) : "-",
      ],
      { kind: "txn_notification", headerText: autoRegisteredTitle(petLabel) }
    );
    return;
  }
  if (!env.WHATSAPP_TEMPLATE_AUTO_TXN) {
    console.log(`WhatsApp: aviso de registro automático no enviado a ${phoneNumber} (ventana cerrada y sin WHATSAPP_TEMPLATE_AUTO_TXN).`);
    return;
  }
  await sendTemplateMessage(
    phoneNumber,
    env.WHATSAPP_TEMPLATE_AUTO_TXN,
    env.WHATSAPP_TEMPLATE_AUTO_TXN_LANG,
    [
      transaction.merchant || transaction.description || "Sin nombre",
      formatAmount(transaction),
      transaction.category?.name ?? "Sin categoría",
      formatTxnDate(transaction),
      transaction.bankKey ? formatBankLabel(transaction.bankKey) : "-",
    ],
    { kind: "txn_notification" }
  );
}

/**
 * Traduce el id de un botón interactivo al texto equivalente que ya
 * entiende handleIncomingMessage, para no duplicar la lógica de
 * confirmar/rechazar.
 */
export function textForButtonReply(buttonId: string): string | null {
  if (buttonId === BUTTON_ID_CONFIRM) return "confirmar";
  if (buttonId === BUTTON_ID_REJECT) return "no";
  if (buttonId === BUTTON_ID_IMAGE_EXPENSE) return "gasto";
  if (buttonId === BUTTON_ID_IMAGE_TRANSFER) return "traspaso";
  if (buttonId === BUTTON_ID_IMAGE_INCOME) return "ingreso";
  if (buttonId === BUTTON_ID_CAT_USE) return "usar categoria existente";
  if (buttonId === BUTTON_ID_CAT_NEW) return "crear categoria nueva";
  if (buttonId === BUTTON_ID_CAT_NO) return "no crear";
  if (buttonId === "web_yes") return "sí";
  if (buttonId === "web_no") return "no";
  return null;
}


/**
 * Chat web del dashboard: ejecuta EXACTAMENTE la misma lógica de
 * handleIncomingMessage, pero capturando las respuestas en vez de mandarlas
 * por WhatsApp. No toca la ventana de 24 h ni los contadores de mensajes.
 */
export async function handleWebMessage(userId: string, text: string, contextMessageId?: string | null): Promise<WebReply[]> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phoneNumber: true } });
  if (!user) return [];
  const { replies } = await runInWebChannel(() => handleIncomingMessage(user.phoneNumber ?? `web:${userId}`, text, contextMessageId));
  return replies;
}

/** Chat web: imagen (captura de transferencia) o nota de voz ya cargada desde el navegador (sin pasar por Meta). */
export async function handleWebMedia(
  userId: string,
  kind: "image" | "audio",
  media: { base64: string; mimeType: string }
): Promise<WebReply[]> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phoneNumber: true } });
  if (!user) return [];
  const { replies } = await runInWebChannel(() =>
    kind === "image"
      ? handleIncomingImage(user.phoneNumber ?? `web:${userId}`, "web", media)
      : handleIncomingAudio(user.phoneNumber ?? `web:${userId}`, "web", null, media)
  );
  return replies;
}

/**
 * Aviso de movimiento nuevo detectado en el correo, para el CHAT WEB (todos los planes, sin costo
 * de Meta). Pendiente -> con botones Anotar/Descartar ligados a ese movimiento; auto-registrado ->
 * solo informativo con botón Eliminar. No toca el aviso de WhatsApp. Se omiten movimientos viejos
 * (sincronización histórica) para no inundar el chat.
 */
export async function notifyWebChatTransaction(
  userId: string,
  transaction: Transaction & { category?: { name: string } | null },
  petLabel?: PetPersona | null
): Promise<void> {
  if (isWebChannel()) return; // ya va en las respuestas del propio chat
  if (Date.now() - transaction.occurredAt.getTime() > 48 * 60 * 60 * 1000) return;
  if (transaction.status === "AUTO_CONFIRMED") {
    await recordWebBotMessage(userId, buildAutoRegisteredBody(transaction, petLabel), [
      { id: `web_del:${transaction.id}`, title: "🗑️ Eliminar" },
    ]);
    return;
  }
  await recordWebBotMessage(userId, buildNotificationBody(transaction, petLabel), [
    { id: `web_ok:${transaction.id}`, title: "✅ Anotar" },
    { id: `web_no:${transaction.id}`, title: "🗑️ Descartar" },
  ]);
}
