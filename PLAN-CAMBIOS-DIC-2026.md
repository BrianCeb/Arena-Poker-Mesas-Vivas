# Plan de cambios — diciembre 2026

Contexto para Claude Code. Tres cambios nuevos sobre Mesas Vivas, decididos el 4/12/2026.
**Una rama por cambio** (decisión de Brian, 4/12), para poder desplegar el punto 1 sin esperar a los
otros dos. La del punto 1 es `feature/cierre-jornada-06`. Mergear a `main` recién después de probar
— producción se actualiza con `git pull` sobre `main`.

**Forma de trabajo:** un cambio a la vez, archivo por archivo. Antes de modificar un archivo,
leerlo completo. Explicar el cambio, aplicarlo, correr `npm test` en el backend, y esperar
confirmación antes de seguir. Si algo contradice una decisión anterior del CLAUDE.md, avisar
antes de cambiarlo.

**Orden:** 1 → 2 → 3.

## Decisiones tomadas el 4/12 (después de escribir este plan)

Las secciones de abajo ya están actualizadas con esto; se listan acá para no perderlas de vista:

1. **A las 06:00 las mesas NO se cierran** — quedan abiertas y vacías para que se anote la gente del
   día siguiente. Reemplaza la opción "cerrar las mesas" que estaba a confirmar en el punto 1.
2. **La apertura oficial es a las 14 hs**, y hay que destacarlo en un mensaje, pero anotarse sigue
   habilitado a cualquier hora (informativo, no una restricción técnica).
3. **Punto 2 usa el enum `WaitingListOrigin` que ya existe**, en lugar de agregar un campo `source`
   nuevo como decía el plan original.
4. **El punto crítico de los índices únicos de MariaDB quedó resuelto y no requiere migración
   manual** — ver el detalle en el punto 1. El riesgo real resultó ser el orden del ENUM.

---

## 1. Cierre de jornada a las 06:00

**Cambia una decisión anterior:** hasta ahora no había expiración automática de inscripciones.
Ahora sí: a las 06:00 el casino cierra y no queda nadie, ni anotado, ni presente, ni sentado.

### Comportamiento
- A las 06:00 (America/Argentina/Buenos_Aires = 09:00 UTC fijo, Argentina no tiene horario de verano):
  - Toda inscripción activa (`ANOTADO`, `PRESENTE`, `SENTADO`) pasa a un estado nuevo **`EXPIRADO`**
    (no se borra: queda historial).
  - **Las mesas NO se cierran** (decisión de Brian, 4/12 — reemplaza la opción que estaba a confirmar):
    quedan `ABIERTA` y vacías, para que los jugadores del día siguiente puedan anotarse. No se toca
    `casino_tables.status` ni `TableStatusHistory`.
    - Esto funciona sin cambios porque "Armando mesa" / "En juego" / "completa" **no son estados
      persistidos**: se derivan en vivo de los contadores (`tableService.ts` → `listTables`, que ya
      lo documenta). Vaciar la lista alcanza para que la mesa vuelva a mostrarse como "Armando mesa"
      con 0 jugadores.
    - `TableStatus` solo tiene `CERRADA` / `ABIERTA` / `SUSPENDIDA`; ninguno hace falta tocar.
- **Apertura oficial 14:00** (decisión de Brian, 4/12): las mesas abren a las 14 hs, pero **anotarse
  está habilitado a cualquier hora**. Hay que destacarlo en un mensaje visible en la vista pública
  (no es una restricción técnica: no se bloquea nada por horario, es informativo).
- Criterio: vence todo lo activo cuyo `createdAt` sea anterior al **último corte de las 06:00**.
  Función pura `getLastCutoff(now: Date): Date`, con tests unitarios (antes de las 6, después de las 6,
  justo a las 6, cambio de mes).

### Cuándo corre
1. Con `node-cron` a las `0 6 * * *`, `timezone: "America/Argentina/Buenos_Aires"`.
2. **Al arrancar el backend** (recupera la corrida si el server estaba caído a las 06:00).
3. Es idempotente: correrlo dos veces no hace nada la segunda.

### Requisitos
- Todo en una transacción.
- Emitir los eventos de Socket.IO correspondientes por cada mesa afectada (contadores públicos y
  card "Mis inscripciones" se actualizan solos).
- Un registro de auditoría por corrida (`END_OF_DAY_CLOSE`, con cantidad de inscripciones vencidas
  — ya no hay mesas cerradas que contar), con actor = sistema.
  - **Verificado (4/12):** `AuditLog.actorId` es `String?` (nullable), así que va `actorId: null`;
    no hace falta inventar un usuario sistema. Y `AuditLog.action` es `String` libre, así que
    `END_OF_DAY_CLOSE` no necesita migración de enum.
- **Cash-out de los `SENTADO` vencidos (consecuencia aceptada, 4/12):** al vencer automáticamente no
  hay a quién preguntarle el cash-out, así que esas filas quedan con `cashOutAmount` / `cashOutAt`
  en `null`. El job es la red de seguridad para lo que el staff se olvidó de cerrar; lo correcto
  sigue siendo que retiren a los sentados con su cash-out antes de las 06:00. Efecto: para esos
  casos no dispara la alerta anti-fraude de `RECENT_CASHOUT_WINDOW_MINUTES`, lo cual es irrelevante
  porque a esa hora el casino cierra. Pendiente opcional: mostrar en el panel qué inscripciones
  quedaron vencidas sin cash-out.
- Agregar labels de `EXPIRADO` y de la nueva acción en los helpers de traducción de `AdminAuditLog.tsx`
  (`actionLabel`, `statusValueLabel`) y en la vista del jugador.

### ✅ RESUELTO (4/12) — índices únicos de MariaDB
Era el punto crítico del plan. **Revisado el SQL real: no hay problema y no hace falta ninguna
migración manual para los índices.**

Ojo: los triggers vigentes **no** son los de `mysql_partial_unique_workaround`, sino los que
recreó `add_marketing_consent_and_presente_status` al agregar `PRESENTE`. Lo que corre hoy es:

- `waiting_list_entries_active_per_table_unique` (los 2 triggers, INSERT y UPDATE):
  `CASE WHEN NEW.status IN ('ANOTADO', 'PRESENTE', 'SENTADO') THEN SHA2(...) ELSE NULL END`
- `waiting_list_entries_seated_unique` (columna generada STORED):
  `CASE WHEN status = 'SENTADO' THEN SHA2(...) ELSE NULL END`

Las dos son **listas explícitas de inclusión**, no exclusiones. Entonces `EXPIRADO` cae solo del
lado inactivo, las claves pasan a `NULL`, y MariaDB trata cada `NULL` como valor distinto → una
inscripción vencida **no** bloquea anotarse al día siguiente. Los triggers no se tocan.

Verificado contra la base local (4/12) con filas de prueba: una `RETIRADO` queda con
`active_per_table_key` y `seated_key` en `NULL`, exactamente el comportamiento que va a tener
`EXPIRADO`. El `SHA2` de MariaDB coincide con el `crypto` de Node, así que la fórmula está
confirmada y no inferida.

### ⚠️ El riesgo real está en otro lado: el orden del ENUM
MySQL/MariaDB guardan las columnas `ENUM` por **posición ordinal**, no por texto. `EXPIRADO` tiene
que ir **al final** de la lista en el `MODIFY COLUMN`; si se inserta en el medio, las filas
existentes quedan remapeadas en silencio a otro estado (`RETIRADO` se leería como
`CANCELADO_ADMIN`, etc.). Queda un comentario inline en `schema.prisma` para que nadie lo "ordene".

Además, el `MODIFY COLUMN` de `status` toca una columna de la que **depende la columna generada
`seated_key`**. Hay precedente de que funciona (la migración de `PRESENTE` hizo exactamente eso),
pero hay que verificar después de aplicar que `seated_key`, los 2 índices únicos y los 2 triggers
siguen en pie (`SHOW CREATE TABLE waiting_list_entries`, `SHOW TRIGGERS`).

Recordatorio: **nunca `prisma db push`** contra esta base.

---

## 2. Anotados por WhatsApp

Para gente mayor que no usa la app: el staff la carga desde el panel. Para el resto de los jugadores
es un anotado más (la vista pública solo muestra cantidades). En el panel admin se ve con una
etiqueta "WhatsApp", visible solo para el staff.

### Modelo
**Decisión de Brian (4/12): NO se agrega un campo `source` nuevo. Se extiende el enum
`WaitingListOrigin` que ya existe.**

Al escribir el plan no se había visto que el modelo ya tiene resuelto este campo:

```prisma
enum WaitingListOrigin {
  APP
  MANUAL_STAFF
}

model WaitingListEntry {
  origin  WaitingListOrigin @default(APP) @map("origin")
}
```

Así que el cambio es agregar un valor:

```prisma
enum WaitingListOrigin {
  APP
  MANUAL_STAFF
  WHATSAPP        // <- al final, por el tema de los ordinales del ENUM
}
```

- Ventaja: no se duplica un concepto que ya existe, las inscripciones viejas ya están en `APP` /
  `MANUAL_STAFF` sin necesidad de backfill, y el `MANUAL_STAFF` actual ya cubre el
  "STAFF_PRESENCIAL" que proponía el plan original.
- `WHATSAPP` va **al final** del enum, por el mismo motivo de ordinales que `EXPIRADO` (ver punto 1).
- Hay que revisar los lugares que hoy discriminan por `origin` para que contemplen el valor nuevo.

### Alta desde el panel
- Opción nueva "Anotado por WhatsApp" en el alta manual de lista de espera:
  - **Con cuenta**: buscar al usuario → entra como `ANOTADO`, `origin = WHATSAPP`.
  - **Sin cuenta**: **solo nombre** (decisión de Brian: no se pide documento ni teléfono).
    Entra como `ANOTADO` (no `PRESENTE`: todavía no llegó), `userId = null`, `origin = WHATSAPP`.
- Cuando llega: el staff lo marca `PRESENTE` y después lo sienta, flujo normal (el estado `PRESENTE`
  ya está implementado — verificarlo en el código).
- Vence a las 06:00 como cualquier otra inscripción.
- Auditoría: quién lo cargó y `origin = WHATSAPP`.

### ✅ RESUELTO (4/12) — el documento nulo era más grave de lo que decía este plan

El plan pedía "revisar que el trigger de unicidad y la alerta anti-fraude no rompan con documento
nulo". Al revisarlo contra la base aparecieron **dos cosas peores que "no aplica"**:

**1. La base deja de aplicar DOS restricciones, no una.** Las 2 expresiones de unicidad parcial se
calculan con `SHA2(CONCAT(document_type, ':', document_number, ...))`, y en MySQL/MariaDB `CONCAT`
con cualquier `NULL` devuelve `NULL`. Una fila sin documento deja las 2 claves en `NULL`, y como el
`UNIQUE` trata cada `NULL` como distinto, no se aplica ni la de duplicados por mesa ni
`waiting_list_entries_seated_unique`, que es la de **"SENTADO en una sola mesa"** — una regla central
del CLAUDE.md que este plan no había previsto perder. Comprobado insertando 2 filas `SENTADO` sin
documento en una tabla réplica: entraron las dos.

**2. Prisma confundía personas distintas.** Prisma traduce `where: { documentNumber: null }` a
`IS NULL`, que matchea **cualquier** fila sin documento. La búsqueda de "ya está sentado en otra
mesa" usaba el documento crudo de la inscripción: con documentos nullable habría encontrado a **otro**
anotado por WhatsApp sentado en otra mesa y lo habría **retirado de su mesa por equivocación**,
dejando una auditoría `PLAYER_AUTO_LEFT_TABLE_ON_RESEAT` sobre la persona equivocada.

**Decisión de Brian (4/12): el documento se pide AL SENTAR, no al anotar.** Se lo anota con solo el
nombre, como estaba decidido; cuando llega al casino y el staff lo va a sentar, ahí sí se le pide el
documento (`seatFromWaitingList` lo exige con 400). Los tres controles vuelven a aplicar justo en el
único momento en que hay riesgo real: sentar es cuando se puede duplicar una sesión o cobrar dos
veces. Mientras está en la cola, con el nombre le alcanza al staff.

### Consecuencias que quedan (aceptadas)
- Mientras no tenga documento, la base no impide dos inscripciones de la misma persona en la misma
  mesa. Evitar duplicados queda a criterio del staff, que ve el nombre en la lista.
- `checkRecentCashOutWarning` corta temprano con documento nulo (devuelve `null`), así no muestra el
  cash-out de otra persona.

### ✅ TERMINADO (4/12)
Rama `feature/anotados-whatsapp`, que sale de `feature/cierre-jornada-06` y **contiene el punto 1**
(se mergea todo junto, decisión de Brian). 4 commits + la doc en `CLAUDE.md`.

- Migración `optional_document_and_whatsapp_origin`: `WHATSAPP` al final del enum y documento
  opcional. 13/13 verificaciones OK contra la base local.
- `last_name` sigue `NOT NULL`: se guarda `""` y se completa al sentar. Nullable obligaría a chequear
  null en los ~8 lugares del front que muestran "nombre apellido".
- El documento al sentar se pide con un **select + input en la fila**, no con un `window.prompt`: con
  un prompt habría que asumir el tipo de documento, y la clave de unicidad es `SHA2(tipo:número)`,
  así que cargar un pasaporte como DNI generaría una clave que no corresponde a esa persona.
- 12 tests nuevos (85 → 97), incluido uno que afirma que **nunca** se consulta con documento nulo.
- ⚠️ **Al desplegar**: esta migración también tiene que correr ANTES del `git pull`.

---

## 3. Registro e inicio de sesión con Google

### Enfoque
- Frontend: botón oficial de **Google Identity Services** → devuelve un ID token.
- Backend: endpoint nuevo (ej. `POST /auth/google`) que valida el token con `google-auth-library`
  (`verifyIdToken`, `audience = GOOGLE_CLIENT_ID`) y emite **los mismos access/refresh tokens que
  el login actual**. No usar Passport. No requiere Turnstile.
- Variables nuevas: `GOOGLE_CLIENT_ID` (backend) y `VITE_GOOGLE_CLIENT_ID` (frontend), agregar a
  los `.env.example` y a `README-PRODUCCION.md`.

### Google Cloud (lo gestiona Brian desde su cuenta)
- Proyecto en Google Cloud Console con la cuenta de Brian → cliente OAuth tipo "Aplicación web".
- Orígenes de JavaScript autorizados: `http://localhost:5173` (dev) y `https://arenamaipu.com.ar`.
- Pantalla de consentimiento: scopes básicos (`openid`, `email`, `profile`), publicada "En producción"
  (en modo "Testing" solo pueden entrar los usuarios de prueba cargados).

### Modelo
- `User.passwordHash` → opcional.
- `User.googleId` → `String? @unique`.

### Flujo
1. Ingreso con Google, email no existe → se crea la cuenta con nombre, apellido y email de Google,
   email ya verificado, estado **perfil incompleto**.
2. Pantalla **"Completá tu perfil"**: documento (tipo + número), sexo, fecha de nacimiento,
   aceptación de T&C (con versión y fecha, igual que el registro actual) y checkbox opcional de
   novedades (`marketingConsent`). Validar documento único.
3. Mientras el perfil está incompleto puede entrar, pero **no puede anotarse en mesas** (validarlo en
   backend, no solo en la UI).

### Vinculación con cuentas existentes (seguridad)
- Si ya existe una cuenta con ese email:
  - **Activa** (email verificado) → vincular `googleId` y loguear.
  - **Pendiente de verificación** → vincular, activar y **borrar el `passwordHash`** (pudo haberla
    creado otra persona con un email ajeno).
  - **Bloqueada/deshabilitada** → rechazar igual que el login normal.
- Exigir `email_verified === true` en el token de Google.

### Detalles
- Cuentas sin contraseña: ocultar "Cambiar contraseña" en el perfil. "Olvidé mi contraseña" para ese
  email: responder igual que siempre (no revelar nada).
- Tests de `authService` para: alta nueva, vinculación activa, vinculación pendiente, cuenta bloqueada,
  token inválido, perfil incompleto intentando anotarse.
