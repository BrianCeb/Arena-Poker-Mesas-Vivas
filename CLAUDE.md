# CLAUDE.md — Mesas Vivas (Arena Poker)

> Reconstruido el 4/12/2026 a partir del historial de decisiones del proyecto.
> Si algo de acá no coincide con el código, **el código manda**: avisar la diferencia y corregir este archivo.

## Qué es

Sistema web (PWA) de **mesas vivas (cash game de póker)** para el casino **Arena Poker** (Arena Maipú,
dominio `arenamaipu.com.ar`). Los jugadores ven las mesas abiertas y se anotan en listas de espera; el
personal gestiona mesas, listas, usuarios y torneos desde un panel admin. Incluye calendario público de
torneos.

Identidad visual propia basada en el logo real de Arena Poker (gradiente rojo carmesí → violeta).
Inspirado conceptualmente en otra app del rubro, **sin copiar diseño, código ni identidad visual**.

## Forma de trabajo (importante)

- Trabajar **un cambio a la vez, archivo por archivo**: leer el archivo completo antes de modificarlo,
  explicar el cambio, aplicarlo, indicar cómo probarlo, y esperar confirmación antes de seguir.
- No asumir el contenido de archivos que no se leyeron. No romper funcionalidades existentes.
- Si un cambio contradice una decisión anterior de este archivo, **avisar antes de cambiarla**.
- Nada de grandes bloques de código sin explicación.
- Correr `npm test` en el backend después de tocar lógica de negocio.
- Trabajar en ramas. **Producción se actualiza con `git pull` sobre `main`**: solo mergear a `main`
  lo que ya está probado.

## Stack

- **Monorepo**: `mesas-vivas-backend/` y `mesas-vivas-frontend/` (verificar nombres exactos en el repo).
- **Backend**: Node.js + Express + TypeScript, Prisma ORM, Socket.IO (tiempo real), `nodemailer` (SMTP),
  Vitest (+ `vitest-mock-extended` para mockear Prisma).
- **Frontend**: React + Vite + TypeScript, `vite-plugin-pwa`, tema claro/oscuro.
- **Base de datos**: **MariaDB 10.5** (`provider = "mysql"` en Prisma), `utf8mb4` / `utf8mb4_unicode_ci`.
- **Auth propia**: access token + refresh token (renovación automática en el front al recibir 401).
  Contraseñas hasheadas. Verificación de email y reset de contraseña por mail.
- **Captcha**: Cloudflare Turnstile en registro, login y olvidé mi contraseña (`middleware/captcha.ts`).
- **Email**: SMTP del casino (`mail.arenamaipu.com.ar`, puerto 587 TLS). Plantillas con el logo
  embebido como adjunto `cid`.

## Producción

- Servidor propio del casino con **Apache** como reverse proxy y `pm2`. Lo despliega el equipo de
  sistemas (Horacio). Guía completa en `README-PRODUCCION.md`.
- **No hay acceso directo a la base desde afuera** (solo phpMyAdmin). Las migraciones las corre
  Horacio en el servidor con `npx prisma migrate deploy`. En local se usa `prisma migrate dev`.
  - **Excepción para Claude Code (4/12):** `prisma migrate dev` es interactivo y **se niega a correr**
    en una sesión no interactiva (`Error: Prisma Migrate has detected that the environment is
    non-interactive`), así que Claude no puede usarlo. Procedimiento acordado para que lo haga Claude:
    1. Escribir el `migration.sql` a mano en `prisma/migrations/<timestamp>_<nombre>/` (es lo que
       igual había que hacer: el SQL de esta base se edita a mano, ver reglas de abajo).
    2. Aplicarlo con `npx prisma migrate deploy` — no es interactivo, no usa shadow database y
       **no tiene riesgo de ofrecer un reset** (que borraría los triggers y columnas generadas
       manuales). Es además el mismo comando que corre Horacio, así que prueba su camino real.
    3. `npx prisma generate` después, porque `migrate deploy` no regenera el cliente (`migrate dev` sí).
    4. `npx prisma migrate status` para confirmar que no quedó drift.
  - Si la migración la aplica Brian a mano, puede seguir usando `prisma migrate dev` normalmente.
    Si Prisma ofrece **resetear** la base, decir NO siempre.
- Variables de entorno: ver `.env.example` de backend y frontend (`FRONTEND_ORIGIN`, `VITE_API_URL`,
  `TURNSTILE_SECRET_KEY`, `VITE_TURNSTILE_SITE_KEY`, `SEED_ADMIN_EMAIL`, `SEED_DEMO_TABLES`,
  `RECENT_CASHOUT_WINDOW_MINUTES`, SMTP…). Nunca hardcodear URLs (pasó con `socket.ts`).
- Linux distingue mayúsculas/minúsculas en imports: cuidar que el nombre del archivo coincida exacto.
- `tsc` no copia estáticos: `src/assets` (logo del email) tiene que llegar a `dist/`.
- `app.set("trust proxy", 1)` está puesto a propósito (rate limiting e IP de auditoría detrás del proxy).

## ⚠️ Reglas de base de datos que no hay que romper

- **Nunca correr `prisma db push`** contra esta base: borraría las columnas/índices manuales de abajo.
- La migración manual `mysql_partial_unique_workaround` reemplaza los índices únicos parciales de
  Postgres (MariaDB no los tiene). Usa `SHA2(...)` y `NULL` cuando la fila no está "activa":
  1. `casino_tables_name_active_unique`: columna generada (nombre de mesa único entre mesas no borradas).
  2. `waiting_list_entries_active_per_table_unique`: **TRIGGER** `BEFORE INSERT`/`BEFORE UPDATE`
     (no puede ser columna generada porque `table_id` es FK, error 1901). Impide dos inscripciones
     activas del mismo jugador en la misma mesa.
  3. `waiting_list_entries_seated_unique`: columna generada. Impide estar SENTADO en dos mesas a la vez.
- Estas columnas están declaradas en `schema.prisma` como `Unsupported(...)` con `@@unique(map: ...)`
  para que Prisma no las detecte como drift.
- **Si se agrega un estado nuevo a `WaitingListStatus`, revisar si estas expresiones lo consideran
  activo o no.**
- No actualizar Prisma a una versión mayor sin planificarlo aparte.

## Reglas de negocio

### Mesas
- 3 mesas que pueden estar abiertas en simultáneo, 9 jugadores de capacidad cada una (configurable).
- Mínimo de jugadores para arrancar configurable por mesa (por defecto 4).
- Estados visibles: "Armando mesa", "En juego", etc. Soporta modo/monto de **stradle**.
- Baja lógica (`deleted_at`).

### Lista de espera
- **No hay posición numérica**: se muestra cuántos esperan y cuántos cupos hay. El orden para sentarse
  lo define la **llegada física** al casino, a criterio del personal.
- Estados (`WaitingListStatus`): `ANOTADO` → `PRESENTE` → `SENTADO`, más `RETIRADO`,
  `CANCELADO_ADMIN` y `EXPIRADO`.
  - `PRESENTE` lo marca **solo el personal**, nunca el jugador. Es informativo: no cambia la prioridad.
  - `EXPIRADO` lo pone **solo el cierre de jornada** (ver abajo), nunca una persona.
- La definición de qué estados cuentan como **activos** vive en `src/lib/waitingListStatus.ts`
  (`ACTIVE_ENTRY_STATUSES` = `ANOTADO`, `PRESENTE`, `SENTADO`; y `WAITING_ENTRY_STATUSES` = las dos
  primeras, para "en espera, todavía no sentado"). **No duplicar esas listas a mano**: tienen que
  coincidir con las expresiones de unicidad parcial de MariaDB. Hay un test que falla si se agrega
  un estado al enum y no se lo clasifica.
- **Multi-mesa**: un jugador puede estar anotado en varias mesas a la vez, pero **SENTADO en una sola**.
  Si el personal lo sienta en otra, se lo mueve automáticamente en una transacción
  (`PLAYER_AUTO_LEFT_TABLE_ON_RESEAT`).
- Un jugador SENTADO **no puede auto-retirarse**: lo retira el personal.
- Al retirar a un SENTADO se pregunta el **cash-out** (`cashOutAmount`/`cashOutAt`).
- **Alerta anti-fraude** no bloqueante: si cobró hace menos de `RECENT_CASHOUT_WINDOW_MINUTES` (120)
  y se lo vuelve a sentar, se muestra cuánto, hace cuánto y en qué mesa.
- **Walk-ins**: el personal puede sentar o anotar a alguien que no se anotó por la app.
  - Con cuenta: búsqueda por documento/nombre.
  - Sin cuenta: invitado con documento + nombre + apellido (`userId = null`). Si ya existe una cuenta
    con ese documento, el backend rechaza (409) para no duplicar identidades.
- **Anotados por WhatsApp** (`origin = WHATSAPP`): ver la sección propia más abajo.
- La presencia física tiene prioridad sobre el orden de la app.
- Todo cambio relevante va a `audit_logs` (quién, qué, cuándo, entidad, antes/después).

### Cierre de jornada a las 06:00
- A las 06:00 el casino cierra y **no queda nadie en las mesas**: toda inscripción activa
  (`ANOTADO`, `PRESENTE`, `SENTADO`) creada antes del corte pasa a `EXPIRADO`. No se borra nada:
  queda el historial.
- **Las mesas NO se cierran.** Quedan `ABIERTA` y vacías, para que se anote la gente del día
  siguiente. No se toca `casino_tables.status` ni `TableStatusHistory`. Funciona sin cambios porque
  "Armando mesa" / "En juego" / "completa" **no son estados persistidos**: se derivan en vivo de los
  contadores (`tableService.listTables`).
- **La apertura oficial de las mesas es a las 14:00**, pero **anotarse está habilitado a cualquier
  hora**. Es informativo (hay un aviso en la vista pública), no una restricción técnica: el backend
  no bloquea nada por horario.
- Corre en dos momentos: por `node-cron` a las `0 6 * * *`
  (`timezone: "America/Argentina/Buenos_Aires"`) y **al arrancar el backend**, para recuperar la
  corrida si el server estaba caído a esa hora. Es idempotente (filtra por `createdAt < corte`), y
  si no hay nada que vencer no escribe auditoría ni emite eventos.
- Un fallo del cierre **no tumba el backend**: se atrapa y se loguea.
- Auditoría: una acción `END_OF_DAY_CLOSE` por corrida, con `actorId: null` (el front lo muestra
  como "Sistema") y `entityType: "EndOfDayRun"`. El `entityId` es el instante del corte.
- **Los `SENTADO` que vencen quedan sin cash-out** (`cashOutAmount`/`cashOutAt` en `null`): al vencer
  automáticamente no hay a quién preguntárselo. El job es la red de seguridad para lo que el staff
  se olvidó de cerrar a mano; lo correcto sigue siendo retirarlos con su cash-out antes de las 06:00.
  La auditoría guarda el desglose por estado previo, así queda rastro de cuántos quedaron así.
- Archivos: `src/lib/endOfDay.ts` (cálculo del horario, función pura), `src/lib/endOfDayScheduler.ts`
  (cron + corrida de arranque), `src/services/endOfDayService.ts` (la transacción).
- ⚠️ `getLastCutoff` usa un **offset fijo de UTC-3**, mientras el cron usa la zona **por nombre**.
  Hoy coinciden porque Argentina no aplica horario de verano desde 2009. Si volviera a aplicarlo,
  habría que pasar el cálculo a algo consciente de la zona horaria.
- ⚠️ La transacción va con `timeout: 30_000` a propósito: el default de Prisma (5 s) **no alcanza**
  en un arranque en frío (se midió un primer query de 5,8 s) y fallaba con `P2028`. No bajarlo.

### Anotados por WhatsApp
- `WaitingListOrigin` = `APP`, `MANUAL_STAFF`, `WHATSAPP`. **`WHATSAPP` va al final** del enum:
  MySQL/MariaDB guardan los ENUM por posición ordinal, no por texto.
- Caso de uso: gente que avisa por mensaje y a la que no se le va a pedir el DNI por chat.
- **Con cuenta**: `addToWaitingList(..., origin: "WHATSAPP")`. Trae el documento del `User`.
- **Sin cuenta**: `addWhatsappGuestToWaitingList` — **solo el nombre** (apellido opcional, se guarda
  `""`). Entra en `ANOTADO`, nunca `PRESENTE`: todavía no llegó al casino. `userId = null` y
  **sin documento**.
- **El documento se pide al SENTAR**, no al anotar (decisión del 4/12). `seatFromWaitingList` acepta
  un tercer parámetro opcional con el documento y lo exige (400) si la inscripción no lo tiene.
  Al escribirlo, los triggers y la columna generada recalculan las claves de unicidad de esa fila.
- ⚠️ **Por qué se pide al sentar, y no nunca**: las 2 expresiones de unicidad parcial se calculan con
  `SHA2(CONCAT(document_type, ':', document_number, ...))`, y en MySQL/MariaDB **`CONCAT` con
  cualquier `NULL` devuelve `NULL`**. Una fila sin documento deja las 2 claves en `NULL`, y como el
  `UNIQUE` trata cada `NULL` como distinto, la base **deja de aplicarle las dos restricciones** —
  incluida "SENTADO en una sola mesa". Comprobado contra la base. Pidiendo el documento al sentar,
  las restricciones vuelven a aplicar en el único momento en que hay riesgo real.
- ⚠️ **Prisma traduce `where: { documentNumber: null }` a `IS NULL`**, que matchea **cualquier** fila
  sin documento. Las consultas que buscan "esta persona por documento" tienen que saltearse o usar un
  documento ya resuelto cuando puede ser nulo; si no, confunden a dos invitados distintos entre sí
  (el peor caso retiraba de su mesa a la persona equivocada). Guardas en `waitingListService.ts`:
  `checkRecentCashOutWarning` corta temprano, y `seatFromWaitingList` consulta con el documento
  resuelto, no con el crudo de la inscripción. Hay tests que afirman las dos cosas.
- Consecuencia aceptada: mientras no tenga documento, la base no impide dos inscripciones de la misma
  persona en la misma mesa. Evitar duplicados queda a criterio del personal, que ve el nombre.
- Vence a las 06:00 como cualquier otra inscripción (no necesitó nada aparte).
- Auditoría: `WHATSAPP_ENTRY_ADDED` al anotar, y `documentoCargadoAlSentar: true` en el `newState`
  de `PLAYER_SEATED_FROM_WAITING_LIST` cuando el documento se completó al sentar.

### Usuarios y roles
- Roles: `ADMIN`, `SUPERVISOR`, `OPERADOR` (más el jugador común). Se asignan con
  `prisma/assign-role.ts` (ver `ROLES.md`), sin pantalla dedicada.
- Auditoría visible para ADMIN/SUPERVISOR.
- Bloquear o deshabilitar una cuenta revoca sus refresh tokens. Cambiar o resetear la contraseña
  revoca todas las sesiones.
- Registro: documento, nombre, apellido, sexo, email, fecha de nacimiento, teléfono y nick opcionales,
  aceptación de T&C con versión y fecha (`TermsVersion`/`UserTermsAcceptance`), y consentimiento de
  novedades opcional y separado (`marketingConsent`, opt-in). El texto de T&C actual es un placeholder.
- "Olvidé mi contraseña" responde siempre lo mismo, exista o no el email.

### Seguridad
- Rate limiting compartido en `middleware/rateLimiter.ts` (`authLimiter`, `readLimiter`).
- CORS restringido a `FRONTEND_ORIGIN`.
- La PWA **no** cachea respuestas de la API (los datos siempre son en vivo).

## Cambios en curso

Ver **`PLAN-CAMBIOS-DIC-2026.md`**: cierre de jornada a las 06:00, anotados por WhatsApp e
ingreso con Google. Orden: 1 → 2 → 3.

- **1. Cierre de jornada a las 06:00 — TERMINADO** (4/12, rama `feature/cierre-jornada-06`).
  Documentado arriba, en "Cierre de jornada a las 06:00".
  ⚠️ **Al desplegar: la migración `add_expirado_status` tiene que correr ANTES de que producción
  haga `git pull`.** Si el código llega primero, el backend intenta escribir `EXPIRADO` en un enum
  que todavía no lo tiene. No tumba el server (el fallo del cierre se atrapa), pero el cierre no
  funciona hasta que la migración esté aplicada.
- **2. Anotados por WhatsApp — TERMINADO** (4/12, rama `feature/anotados-whatsapp`, que sale de
  `feature/cierre-jornada-06` y por lo tanto **contiene el punto 1**). Documentado arriba, en
  "Anotados por WhatsApp".
  ⚠️ **Al desplegar: la migración `optional_document_and_whatsapp_origin` también tiene que correr
  ANTES del `git pull`**, igual que `add_expirado_status`. El código nuevo escribe
  `origin = 'WHATSAPP'` y filas sin documento; sin la migración, los inserts fallan.
- **3. Ingreso con Google** — pendiente.

## Pendientes conocidos (no urgentes)

- Ícono PWA real (falta versión cuadrada del logo; hoy hay un placeholder "AP" y 404 de `icon-192.png`).
- Turnstile: tamaño `flexible` y tema según el modo claro/oscuro.
- Automatizar la copia de `src/assets` a `dist/` en el script `build`.
- Tests de concurrencia reales contra la base (los actuales usan Prisma mockeado) y tests de `authService`.
- URL de bases legales para el checkbox de T&C. Revisión legal del tratamiento de datos (con un
  profesional). Backups de la base.
