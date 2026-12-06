# Plantillas de WhatsApp de Gastia

Fuera de las 24 h desde el último mensaje del usuario, Meta solo permite enviar **plantillas aprobadas**.
Gastia lo decide solo: si el usuario escribió en las últimas 24 h manda texto/imagen libre; si no, usa la plantilla.

Crear en **Meta Business Manager → WhatsApp Manager → Plantillas de mensajes → Crear plantilla**.
Categoría: **Utilidad (Utility)**. Idioma: **Español (es)**. Los nombres deben coincidir con las variables de entorno
(`WHATSAPP_TEMPLATE_WEEKLY`, `WHATSAPP_TEMPLATE_DAILY`, `WHATSAPP_TEMPLATE_LANG`; valores por defecto abajo).

## Qué plan recibe qué
(La tabla viva está en Administración > Planes; se genera desde `src/config/plans.ts`.)
- **Gratis:** sin WhatsApp: no recibe ninguna plantilla ni resumen; chat web con 5 mensajes al día.
- **Básico (S/ 14.90, prueba de 7 días):** resumen semanal (domingo 8:00 p. m.). Registro de consumos **manual** (se confirman en el chat web / "Por revisar"; no puede activar el automático). 0 respuestas del bot por WhatsApp.
- **Pro (S/ 19.90, prueba de 7 días):** registro **manual o automático** a elección; resumen diario fijo a las 9:00 a. m. (Lima) que puede apagar + semanal. Las alertas van dentro del resumen diario (línea "Avisos"). 0 respuestas del bot por WhatsApp.
- **Unlimited (oculto):** igual que Pro, sin tope de mensajes, y recibe aviso por WhatsApp de cada consumo.
- El chat web del dashboard está disponible en todos los planes (tope de 100 mensajes al día).
- No cuentan para el tope: resúmenes programados, código de verificación, bienvenida y el aviso de límite alcanzado.
- Los envíos programados (semanal y diario) llevan un candado en Redis por usuario y periodo: nunca salen dos veces aunque el trabajo se ejecute de nuevo.
- `SUNDAY_MERGE_DAILY_INTO_WEEKLY=true` hace que el domingo solo salga el semanal.

## 1. `gastia_resumen_semanal` (Básico, Pro y Unlimited)
- **Encabezado**: Imagen (ejemplo: cualquier PNG del reporte semanal).
- **Cuerpo**:

```
Hola {{1}}, soy {{2}}. Este es tu resumen semanal ({{3}}): gastaste {{4}} y tu categoría con más gasto fue {{5}}. Tienes {{6}} movimientos pendientes de confirmar. Revisa el detalle en tu dashboard de Gastia.
```
- **Botones**: ninguno (el Básico no tiene chat, y un botón de respuesta rápida generaría una respuesta del bot). Cuando exista el dominio definitivo se puede agregar un botón de enlace `Ver en Gastia`.
- **Ejemplos de variables**: {{1}} Javier · {{2}} Pipo 🐶, tu mascota de Gastia · {{3}} 5 - 11 oct · {{4}} S/ 320.50 · {{5}} Alimentación · {{6}} 3
- {{2}} es la mascota del usuario; sin mascota dice "Gastia" (queda "soy Gastia").

## 2. `gastia_resumen_diario` (Pro y Unlimited)
- **Sin encabezado.**
- **Cuerpo**:

```
Hola {{1}}, soy {{2}}. Ayer registraste {{3}} movimientos por {{4}} y tu categoría con más gasto fue {{5}}. Pendientes por confirmar: {{6}}. Avisos: {{7}}. Revisa el detalle en tu dashboard de Gastia.
```
- **Botones**: ninguno por ahora. Pendiente: cuando exista el dominio definitivo, agregar un botón de enlace `Ver pendientes` que abra el dashboard en "Por revisar" (mismo criterio que el `Ver en Gastia` del semanal).
- **Ejemplos de variables**: {{1}} Javier · {{2}} Pipo 🐶, tu mascota de Gastia · {{3}} 5 · {{4}} S/ 120.00 · {{5}} Alimentación · {{6}} 2 · {{7}} presupuesto de Alimentación al 80 %
- La variable {{7}} reúne en una línea las alertas que no pudieron enviarse antes por tener la ventana de 24 h cerrada; si no hay, dice "ninguno".

## Reglas de Meta que ya cumple el código
- Ninguna variable al inicio ni al final del texto.
- Los valores de las variables no llevan saltos de línea, tabs ni 4+ espacios seguidos (se limpian automáticamente).
- Las variables vacías se reemplazan por "-" o "ninguna".
- Cuerpo de hasta 1024 caracteres.

## Botones de respuesta rápida
Al tocarlos, Meta envía un mensaje de tipo `button`. El webhook lo traduce: "Ver pendientes" → muestra los pendientes;
"Resumen del mes" → inicia el resumen mensual. Además, responder abre una nueva ventana de 24 h (texto libre y gratis).

## Costo
Las plantillas de utilidad se cobran por mensaje enviado fuera de la ventana de 24 h. Consulta la tarifa vigente para
Perú en la página de precios de WhatsApp Business Platform (cambia con el tiempo). Por eso el reporte diario no se envía
si ese día no hubo gastos ni pendientes.

## Probar
1. Crea y espera la aprobación de las 2 plantillas (suele tardar minutos).
2. Activa el reporte diario en Configuración y elige una hora.
3. Para probar la plantilla sin esperar: no escribas al bot durante 24 h (o borra la clave `wa:window:<número>` en Redis) y pide "resumen semanal".

## 3. `notificacion_nuevo_gasto` (aviso por consumo, solo cuando la ventana de 24 h está cerrada)
- Idioma: **Español (PER)** → código `es_PE` (`WHATSAPP_TEMPLATE_TXN_LANG`). Nombre en `WHATSAPP_TEMPLATE_TXN`.
- Cuerpo: `🧾 *Nuevo movimiento detectado*` + Comercio `{{1}}`, Monto `{{2}}`, Categoría `{{3}}`, Fecha `{{4}}`, Banco `{{5}}` + `¿Lo registramos?`
- Botones de respuesta rápida: **Anotar** y **Descartar** (el código envía los payloads `txn_confirm` y `txn_reject`).
- Se usa solo para quien recibe aviso por consumo con botones (plan Unlimited sin registro automático). Con la ventana abierta se manda el mensaje normal con botones.
- Al tocar un botón, el webhook (`type: "button"`) lo traduce a confirmar/descartar usando el id del mensaje (`context.id`).

## 3b. `gastia_gasto_registrado` (aviso por consumo con registro automático, solo con la ventana de 24 h cerrada)
- Categoría sugerida: **Utilidad**. Idioma: **Español (PER)** → `es_PE` (`WHATSAPP_TEMPLATE_AUTO_TXN_LANG`). Nombre en `WHATSAPP_TEMPLATE_AUTO_TXN` (por defecto `gastia_gasto_registrado`; vacío = desactivado).
- Cuerpo: `✅ *Movimiento registrado automáticamente*` + Comercio `{{1}}`, Monto `{{2}}`, Categoría `{{3}}`, Fecha `{{4}}`, Banco `{{5}}` + `Ya quedó anotado en tu dashboard. 👍`
- Ejemplos: {{1}} Bembos · {{2}} S/ 28.50 · {{3}} Restaurantes · {{4}} 01/11/2026 · {{5}} BCP
- Sin botones (el movimiento ya está registrado). Ninguna variable al inicio ni al final del texto.

### 3c. `gastia_gasto_registrado_v2` (misma notificación, igual al mensaje normal: mascota + ícono de categoría)
- Utilidad, Español (PER) → `es_PE`. Nombre en `WHATSAPP_TEMPLATE_AUTO_TXN_V2` (vacío = se sigue usando la 3b).
- **Encabezado (texto):** `{{1}}` → el título: `🐶 Pipo registró un movimiento automáticamente` si el usuario tiene mascota, o `✅ Movimiento registrado automáticamente` si no.
- **Cuerpo:** `🏪 *Comercio:* {{1}}` / `💵 *Monto:* {{2}}` / `{{3}} *Categoría:* {{4}}` (`{{3}}` = ícono de la categoría) / `🗓️ *Fecha:* {{5}}` / `🏛️ *Banco:* {{6}}` + `Ya quedó anotado en tu dashboard. 👍`
- Ejemplos: encabezado `🐶 Pipo registró un movimiento automáticamente` · {{1}} Bembos · {{2}} S/ 28.50 · {{3}} 🍔 · {{4}} Restaurantes · {{5}} 01/11/2026 · {{6}} BCP
- Cuando Meta la apruebe: poner `WHATSAPP_TEMPLATE_AUTO_TXN_V2=gastia_gasto_registrado_v2` en el `.env` y `docker compose restart backend`.

### 3d. `gastia_gasto_registrado_v3` (reemplaza a la v2, que Meta reclasificó como Marketing y bloquea con el error 131049)
- Utilidad, Español (PER) → `es_PE`. Nombre en `WHATSAPP_TEMPLATE_AUTO_TXN_V3` (tiene prioridad sobre v2 y v1; vacío = se usa la v2/v1).
- Sin encabezado. Cuerpo: `✅ Movimiento registrado automáticamente por {{1}}` / `Comercio: {{2}}` / `Monto: {{3}}` / `Categoría: {{4}}` / `Fecha: {{5}}` / `Banco: {{6}}` / `Ya quedó anotado en tu dashboard.` (`{{1}}` = `🐶 Pipo`, o `Gastia` si no tiene mascota).
- Enviada a revisión el 6-dic-2026. Al aprobarse (comprobar que Meta la deje en Utilidad): `WHATSAPP_TEMPLATE_AUTO_TXN_V3=gastia_gasto_registrado_v3` en el `.env` y `docker compose restart backend`.

- Se usa para quien tiene plan Unlimited y registro automático. Con la ventana abierta se manda el mensaje normal. Sin esta plantilla, el aviso solo llega al chat web.

## 4. `gastia_cobro_fallido` (aviso de cobro fallido, solo cuando la ventana de 24 h está cerrada)
- Categoría sugerida: **Utilidad** (aviso transaccional de su suscripción; sin promociones). Idioma: **Español** → código `es` (`WHATSAPP_TEMPLATE_LANG`). Nombre en `WHATSAPP_TEMPLATE_BILLING`.
- Cuerpo: `Hola {{1}}, {{2}}. Gestiona tu suscripción desde tu dashboard de Gastia.`
- Ejemplos: {{1}} Javier · {{2}} el segundo intento de cobro falló; si falla otra vez tu acceso quedará en solo lectura. Actualiza tu tarjeta en Configuración > Plan y suscripción
- Sin botones. Ninguna variable al inicio ni al final del texto (ya cumple la regla de Meta).
- Se manda en el 2.º cobro fallido, al pasar a solo lectura (3.er fallo), al cancelarse la suscripción y al recuperar el pago. Con la ventana abierta va como texto normal.

## 5. `gastia_codigo_verificacion` (código al vincular el número, plan Pro)
- Categoría: **Autenticación**. Idioma: **Español (PER)** → `es_PE` (`WHATSAPP_TEMPLATE_VERIFY_LANG`). Nombre en `WHATSAPP_TEMPLATE_VERIFY`.
- Se crea con el tipo "Código de un solo uso" de Meta: cuerpo fijo (`*{{1}}* es tu código de verificación.`), con botón **Copiar código** (el código también viaja como parámetro del botón) y tiempo de vencimiento opcional (10 min).
- Se manda al número que el usuario quiere vincular (Configuración > Gastia en WhatsApp). Siempre es plantilla: ese número aún no abrió conversación.
- Sin esta plantilla aprobada, en producción vincular falla con "No pudimos enviar el código"; en desarrollo el código se imprime en el log del backend.

## Suscripciones (Culqi): configuración y prueba en sandbox
Variables en el `.env` (NUNCA se suben a git): `PAYMENTS_ENABLED`, `CULQI_PUBLIC_KEY` (pk_test_…), `CULQI_SECRET_KEY` (sk_test_…) y `CULQI_WEBHOOK_SECRET` (una cadena larga aleatoria que inventes).
1. `docker compose up --build -d` (aplica la migración `20261030150000_billing_culqi`).
2. `docker compose exec backend npm run culqi:setup` crea los 12 planes en Culqi y los lista. Verifica en el CulqiPanel (modo integración) que cada uno tenga la frecuencia y los 7 días de prueba correctos.
3. En el CulqiPanel > Eventos > Webhooks, registra `https://<tu-dominio-ngrok>/api/billing/culqi-webhook/<CULQI_WEBHOOK_SECRET>` para los eventos de cargos (charge.creation.succeeded, charge.failed) y suscripciones.
4. En el dashboard: Configuración > Plan y suscripción > elige plan y periodo > tarjeta de prueba de Culqi (4111 1111 1111 1111, cualquier fecha futura y CVV 123).
5. Para ver un cobro fallido usa las tarjetas de prueba de rechazo de Culqi; tras 3 fallos el dashboard queda en solo lectura.


## 6. gastia_resumen_mensual (Pro e Ilimitado)

- **Variable de entorno:** `WHATSAPP_TEMPLATE_MONTHLY` (vacía = no se manda fuera de la ventana de 24 h).
- **Idioma:** es · **Categoría pedida:** Utilidad (Meta puede reclasificarla como Marketing).
- **Encabezado:** imagen (reporte mensual en PNG).
- **Cuerpo:**
  `Hola {{1}}, soy {{2}}. Este es tu resumen de {{3}}: gastaste {{4}}, ingresaste {{5}} y tu categoría con más gasto fue {{6}}. Revisa el detalle completo en tu dashboard de Gastia.`
- **Ejemplos:** {{1}} Javier · {{2}} Monedita, tu gatito · {{3}} octubre 2026 · {{4}} S/ 2,900.00 · {{5}} S/ 4,200.00 · {{6}} Comida
- **Envío:** día 1 de cada mes, 8:00 a. m. (Lima), con el mes completo anterior. Una vez por usuario y mes.
