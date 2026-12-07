import path from "path";
import { GlobalFonts, Image, SKRSContext2D } from "@napi-rs/canvas";
import { fmtNum } from "../utils/money";

/**
 * Estilo compartido de las imágenes de reporte (semanal y mensual): mismo look que el dashboard.
 * Paleta = variables CSS de public/index.html; tipografía Figtree (OFL) desde assets/fonts/figtree;
 * "DejaVu Sans" (instalada en el Dockerfile) cubre flechas y símbolos y "Noto Color Emoji" los íconos.
 */

export type TextAlign = "left" | "right" | "center";
export type FontWeight = 400 | 600 | 700 | 800;

const FONT_DIR = path.resolve(process.cwd(), "assets", "fonts", "figtree");
let fontsReady = false;
function ensureFonts() {
  if (fontsReady) return;
  fontsReady = true;
  for (const w of [400, 600, 700, 800]) {
    try {
      GlobalFonts.registerFromPath(path.join(FONT_DIR, `figtree-latin-${w}-normal.woff2`), `Figtree-${w}`);
    } catch (err) {
      console.error(`Reportes: no se pudo cargar Figtree ${w} (se usará DejaVu Sans):`, err);
    }
  }
}
ensureFonts();

export const fam = (w: FontWeight) => `"Figtree-${w}", "DejaVu Sans"`;
export const EMOJI_FONT = '"Noto Color Emoji"';

export const WIDTH = 1080;
export const PADDING = 48;
export const CONTENT_W = WIDTH - PADDING * 2;

export const C = {
  navy: "#0b2545",
  blue700: "#164b8a",
  blue600: "#1a5da8",
  blue500: "#2472c8",
  blue400: "#5b93d3",
  blue200: "#c3daf3",
  blue100: "#eaf2fb",
  green600: "#1a8a5e",
  green100: "#e3f5ec",
  ink: "#101828",
  inkSoft: "#5b6675",
  inkFaint: "#8b96a5",
  line: "#e3e9f1",
  bg: "#f4f7fb",
  amber: "#b8860b",
  amberBg: "#fbf3e2",
  red: "#d64545",
  gray: "#b4bfcd",
} as const;

// Logo oficial (mismo SVG que public/icons/logo-gastia.svg), embebido para no depender de rutas.
const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M15 7H49a8 8 0 0 1 8 8V39a8 8 0 0 1 -8 8H26L15 57V47a8 8 0 0 1 -8 -8V15a8 8 0 0 1 8 -8Z" fill="#2472C8"/><rect x="18" y="28" width="6" height="11" rx="3" fill="#fff"/><rect x="29" y="21" width="6" height="18" rx="3" fill="#fff"/><rect x="40" y="15" width="6" height="24" rx="3" fill="#fff"/></svg>';
const logoImg = new Image();
logoImg.src = Buffer.from(LOGO_SVG);

export function roundedRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Tarjeta blanca con borde fino y sombra suave, como las del dashboard. */
export function card(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r = 24) {
  ctx.save();
  ctx.shadowColor = "rgba(16,40,80,0.08)";
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  roundedRect(ctx, x, y, w, h, r);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.restore();
  roundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = C.line;
  ctx.stroke();
}

export function money(amount: number, currency: string): string {
  return `${currency === "USD" ? "$" : "S/"} ${fmtNum(amount)}`;
}

export function drawText(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  opts: { size: number; weight?: FontWeight; color?: string; align?: TextAlign; font?: string }
) {
  ctx.font = `${opts.size}px ${opts.font ?? fam(opts.weight ?? 400)}`;
  ctx.fillStyle = opts.color ?? C.ink;
  ctx.textAlign = opts.align ?? "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, x, y);
}

export function wrapLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const t = line ? `${line} ${word}` : word;
    if (ctx.measureText(t).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}

export function shorten(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

/** Franja azul marino con el logo, el título y el subtítulo. Devuelve su alto. */
export function drawHeader(ctx: SKRSContext2D, opts: { tag: string; title: string; subtitle: string }): number {
  const h = 190;
  const g = ctx.createLinearGradient(0, 0, WIDTH, h);
  g.addColorStop(0, C.navy);
  g.addColorStop(1, C.blue700);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, WIDTH, h);
  ctx.drawImage(logoImg, PADDING, 30, 60, 60);
  drawText(ctx, "Gastia", PADDING + 74, 71, { size: 32, weight: 800, color: "#ffffff" });
  drawText(ctx, opts.tag, WIDTH - PADDING, 72, { size: 22, weight: 600, color: C.blue200, align: "right" });
  drawText(ctx, opts.title, PADDING, 132, { size: 38, weight: 800, color: "#ffffff" });
  drawText(ctx, opts.subtitle, PADDING, 166, { size: 22, weight: 600, color: C.blue200 });
  return h;
}

/** Pastilla de variación (verde si mejora, ámbar si empeora, azul si no cambia). */
export function drawPill(ctx: SKRSContext2D, x: number, y: number, text: string, kind: "good" | "warn" | "neutral", size = 19) {
  const color = kind === "good" ? C.green600 : kind === "warn" ? C.amber : C.inkSoft;
  const bg = kind === "good" ? C.green100 : kind === "warn" ? C.amberBg : C.blue100;
  ctx.font = `${size}px ${fam(700)}`;
  const tw = ctx.measureText(text).width;
  const ph = size + 19;
  roundedRect(ctx, x, y, tw + 28, ph, ph / 2);
  ctx.fillStyle = bg;
  ctx.fill();
  drawText(ctx, text, x + 14, y + ph / 2 + size * 0.35, { size, weight: 700, color });
}

/** Caja azul clara con ícono + texto (resumen al pie). Devuelve el borde inferior. */
export function drawInsightBox(ctx: SKRSContext2D, x: number, y: number, w: number, text: string, icon: string): number {
  const iconColW = 92;
  const lh = 31;
  ctx.font = `21px ${fam(600)}`;
  const lines = wrapLines(ctx, text, w - iconColW - 36);
  const th = lines.length * lh;
  const bh = Math.max(124, th + 64);
  roundedRect(ctx, x, y, w, bh, 22);
  ctx.fillStyle = C.blue100;
  ctx.fill();
  roundedRect(ctx, x + 0.5, y + 0.5, w - 1, bh - 1, 22);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = C.blue200;
  ctx.stroke();
  drawText(ctx, icon, x + iconColW / 2 + 8, y + bh / 2 + 14, { size: 38, font: EMOJI_FONT, align: "center" });
  let ly = y + (bh - th) / 2 + 23;
  ctx.font = `21px ${fam(600)}`;
  ctx.fillStyle = C.navy;
  ctx.textAlign = "left";
  for (const l of lines) {
    ctx.fillText(l, x + iconColW, ly);
    ly += lh;
  }
  return y + bh;
}

export function drawFooterBrand(ctx: SKRSContext2D, y: number) {
  drawText(ctx, "Gastia · tus gastos, en orden", WIDTH / 2, y, { size: 18, weight: 600, color: C.inkFaint, align: "center" });
}
