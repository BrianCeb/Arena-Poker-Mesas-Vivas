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
- Estados (`WaitingListStatus`): `ANOTADO` → `PRESENTE` → `SENTADO`, más `RETIRADO` y `CANCELADO_ADMIN`.
  - `PRESENTE` lo marca **solo el personal**, nunca el jugador. Es informativo: no cambia la prioridad.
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
- La presencia física tiene prioridad sobre el orden de la app.
- Todo cambio relevante va a `audit_logs` (quién, qué, cuándo, entidad, antes/después).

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

## Pendientes conocidos (no urgentes)

- Ícono PWA real (falta versión cuadrada del logo; hoy hay un placeholder "AP" y 404 de `icon-192.png`).
- Turnstile: tamaño `flexible` y tema según el modo claro/oscuro.
- Automatizar la copia de `src/assets` a `dist/` en el script `build`.
- Tests de concurrencia reales contra la base (los actuales usan Prisma mockeado) y tests de `authService`.
- URL de bases legales para el checkbox de T&C. Revisión legal del tratamiento de datos (con un
  profesional). Backups de la base.
