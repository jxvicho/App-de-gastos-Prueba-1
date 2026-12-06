import "dotenv/config";
import { z } from "zod";

/**
 * Validamos todas las variables de entorno una sola vez al arrancar.
 * Si falta algo crítico, la app falla rápido con un mensaje claro
 * en vez de romperse a mitad de una petición en producción.
 */
const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  PORT: z.coerce.number().default(4000),
  // Número de proxies de confianza delante del backend (0 = ninguno). Ver src/index.ts.
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  APP_BASE_URL: z.string().url(),
  // URL pública (túnel ngrok) por la que Meta llega al webhook. Opcional: solo para el indicador de estado.
  PUBLIC_URL: z.string().optional(),
  DASHBOARD_BASE_URL: z.string().url(),

  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default("7d"),
  TOKEN_ENCRYPTION_KEY: z.string().min(32),

  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_REDIRECT_URI: z.string().optional().default(""),
  GOOGLE_PUBSUB_TOPIC: z.string().optional().default(""),

  MS_CLIENT_ID: z.string().optional().default(""),
  MS_CLIENT_SECRET: z.string().optional().default(""),
  MS_TENANT_ID: z.string().optional().default("common"),
  MS_REDIRECT_URI: z.string().optional().default(""),

  WHATSAPP_PHONE_NUMBER_ID: z.string().optional().default(""),
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().optional().default(""),
  WHATSAPP_ACCESS_TOKEN: z.string().optional().default(""),
  WHATSAPP_APP_SECRET: z.string().optional().default(""),
  WHATSAPP_VERIFY_TOKEN: z.string().optional().default(""),
  WHATSAPP_API_VERSION: z.string().default("v21.0"),
  // Plantillas aprobadas por Meta para mensajes fuera de la ventana de 24 h
  // (ver docs/plantillas-whatsapp.md). Si no existen en tu cuenta, el envío
  // fuera de ventana falla y queda registrado en el log.
  WHATSAPP_TEMPLATE_WEEKLY: z.string().default("gastia_resumen_semanal"),
  // Plantilla del reporte mensual (vacía = fuera de la ventana de 24 h no se manda por WhatsApp; el chat web igual lo recibe).
  WHATSAPP_TEMPLATE_MONTHLY: z.string().default(""),
  WHATSAPP_TEMPLATE_DAILY: z.string().default("gastia_resumen_diario"),
  WHATSAPP_TEMPLATE_LANG: z.string().default("es"),
  // Aviso por consumo (ventana de 24 h cerrada): 5 variables + botones "Anotar" / "Descartar".
  WHATSAPP_TEMPLATE_TXN: z.string().default("notificacion_nuevo_gasto"),
  WHATSAPP_TEMPLATE_TXN_LANG: z.string().default("es_PE"),
  // Aviso por consumo con registro AUTOMÁTICO cuando la ventana de 24 h está cerrada: 5 variables, sin botones.
  // Vacío = desactivado (el aviso solo queda en el chat web hasta que Meta apruebe la plantilla).
  WHATSAPP_TEMPLATE_AUTO_TXN: z.string().default("gastia_gasto_registrado"),
  WHATSAPP_TEMPLATE_AUTO_TXN_LANG: z.string().default("es_PE"),
  // Versión 2 de la plantilla (encabezado variable con la mascota + ícono de categoría). Si está vacía se usa la anterior.
  WHATSAPP_TEMPLATE_AUTO_TXN_V2: z.string().default(""),
  // Versión 3 (Utilidad): mascota dentro del texto fijo, 6 variables [mascota, comercio, monto, categoría, fecha, banco]. Tiene prioridad sobre v2 y v1.
  WHATSAPP_TEMPLATE_AUTO_TXN_V3: z.string().default(""),
  // true: el domingo solo se envía el reporte semanal (se omite el diario ese día).
  SUNDAY_MERGE_DAILY_INTO_WEEKLY: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  // Chat web dentro del dashboard (misma lógica que el bot de WhatsApp). Apagado por defecto.
  WEB_CHAT_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  // Tope de mensajes por usuario y día en el chat web (cada uno puede llamar a Gemini).
  WEB_CHAT_DAILY_CAP: z.coerce.number().int().positive().default(100),

  ANTHROPIC_API_KEY: z.string().optional().default(""),

  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL_EXTRACTION: z.string().default("gemini-2.5-flash"),

  // Pagos con Culqi (suscripciones). Sin CULQI_SECRET_KEY o con PAYMENTS_ENABLED=false el cobro queda apagado.
  PAYMENTS_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  CULQI_PUBLIC_KEY: z.string().optional().default(""),
  CULQI_SECRET_KEY: z.string().optional().default(""),
  CULQI_API_BASE: z.string().default("https://api.culqi.com/v2"),
  // Secreto que va en la URL del webhook (Culqi no firma los eventos): /api/billing/culqi-webhook/<secreto>
  CULQI_WEBHOOK_SECRET: z.string().optional().default(""),
  // Plantilla de WhatsApp (aprobada por Meta) para avisar de un cobro fallido fuera de la ventana de 24 h.
  // Plantilla de autenticación (código de 6 dígitos) para verificar el número al vincular WhatsApp. Variable {{1}} = código.
  WHATSAPP_TEMPLATE_VERIFY: z.string().default("gastia_codigo_verificacion"),
  WHATSAPP_TEMPLATE_VERIFY_LANG: z.string().default("es_PE"),
  WHATSAPP_TEMPLATE_BILLING: z.string().default("gastia_cobro_fallido"),

  // Correos con acceso al panel de administración (/admin.html), separados por coma. Vacío = nadie.
  ADMIN_EMAILS: z.string().optional().default(""),

  // Envío de correos transaccionales (recuperación de contraseña, etc.)
  RESEND_API_KEY: z.string().optional().default(""),
  EMAIL_FROM: z.string().default("Gastia <onboarding@resend.dev>"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Variables de entorno inválidas:", parsed.error.flatten().fieldErrors);
  throw new Error("Configuración de entorno inválida. Revisa tu archivo .env contra .env.example");
}

export const env = parsed.data;

// En producción no se arranca con los secretos de ejemplo del .env.example.
if (env.NODE_ENV === "production") {
  const weak = [env.JWT_SECRET, env.TOKEN_ENCRYPTION_KEY].some((v) => /cambia-esto/i.test(v));
  if (weak) throw new Error("JWT_SECRET o TOKEN_ENCRYPTION_KEY siguen con el valor de ejemplo. Genera valores aleatorios (openssl rand -hex 32).");
}
