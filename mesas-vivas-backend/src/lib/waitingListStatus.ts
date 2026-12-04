import { WaitingListStatus } from "@prisma/client";

// ─────────────────────────────────────────────────────────────
// Qué significa que una inscripción esté "activa"
// ─────────────────────────────────────────────────────────────
//
// Esta definición estaba duplicada a mano en 12 lugares de los services.
// Centralizarla acá no es solo cosmético: la lista TIENE QUE COINCIDIR
// con las expresiones de unicidad parcial de MariaDB, que son las que de
// verdad impiden inscripciones duplicadas. Si las dos se desincronizan,
// la app y la base dejan de opinar lo mismo sobre quién está anotado.
//
// ⚠️ AL AGREGAR UN ESTADO NUEVO A WaitingListStatus, preguntarse si es
// ACTIVO o INACTIVO, y actualizar los DOS lados:
//
//   1. Este archivo (si el estado es activo).
//   2. Los triggers de `active_per_table_key` en una migración manual
//      nueva (son un DROP + CREATE de los 2 triggers; ver la migración
//      `add_marketing_consent_and_presente_status` como ejemplo, que fue
//      la que sumó PRESENTE).
//
// Ejemplos de cada caso, para que quede claro el criterio:
//   - PRESENTE (28/9) es ACTIVO  -> hubo que sumarlo acá Y recrear los
//     triggers.
//   - EXPIRADO (4/12) es INACTIVO -> no va acá, y por eso su migración
//     NO tocó los triggers: cae solo en el ELSE NULL de la expresión.

/**
 * Una inscripción está ACTIVA cuando ocupa un lugar en la mesa, ya sea
 * esperando o jugando. Es la definición que usa la restricción de
 * unicidad de la base: una persona no puede tener dos inscripciones
 * activas en la misma mesa.
 *
 * Los estados que quedan afuera son los terminales: `RETIRADO`,
 * `CANCELADO_ADMIN` y `EXPIRADO`. Una inscripción en cualquiera de esos
 * ya no cuenta para nada y no bloquea anotarse de nuevo.
 *
 * Tiene que coincidir con el `IN (...)` de los triggers
 * `waiting_list_entries_active_per_table_key_ins` / `_upd`.
 */
export const ACTIVE_ENTRY_STATUSES = [
  WaitingListStatus.ANOTADO,
  WaitingListStatus.PRESENTE,
  WaitingListStatus.SENTADO,
] as const;

/**
 * Subconjunto de las activas: las que están EN ESPERA, todavía no
 * sentadas. `ACTIVE_ENTRY_STATUSES` = esto + `SENTADO`.
 *
 * No se puede usar una sola lista para los dos casos: hay lógica que
 * necesita distinguirlos. `seatFromWaitingList` tiene que rechazar a
 * alguien que ya está `SENTADO`, mientras `removeEntry` tiene que
 * aceptarlo.
 *
 * `PRESENTE` cuenta como "esperando": es informativo (la persona ya
 * llegó físicamente al casino) y no cambia la prioridad ni implica estar
 * jugando.
 */
export const WAITING_ENTRY_STATUSES = [
  WaitingListStatus.ANOTADO,
  WaitingListStatus.PRESENTE,
] as const;

/** `"ANOTADO" | "PRESENTE"` — derivado, para no repetir los literales. */
export type WaitingEntryStatus = (typeof WAITING_ENTRY_STATUSES)[number];

// Las constantes son `readonly` para que nadie las mute por accidente,
// pero Prisma pide un array mutable en sus cláusulas `in`. De ahí los
// helpers: evitan tener que escribir el spread en cada consulta.
export const activeStatusFilter = (): WaitingListStatus[] => [...ACTIVE_ENTRY_STATUSES];
export const waitingStatusFilter = (): WaitingListStatus[] => [...WAITING_ENTRY_STATUSES];

// Predicados, en vez de exponer `.includes` en cada llamada. Hacen falta
// porque las constantes son tuplas `as const` (para poder derivar
// `WaitingEntryStatus`), y `.includes()` sobre una tupla no acepta un
// `WaitingListStatus` cualquiera como argumento: TypeScript lo rechaza
// por ser un tipo más ancho que los literales de la tupla. El cast
// interno a `readonly WaitingListStatus[]` es seguro y queda encapsulado
// en un solo lugar.

/** ¿Esta inscripción ocupa un lugar en la mesa (esperando o jugando)? */
export const isActiveStatus = (status: WaitingListStatus): boolean =>
  (ACTIVE_ENTRY_STATUSES as readonly WaitingListStatus[]).includes(status);

/** ¿Esta inscripción está esperando, todavía sin sentarse? */
export const isWaitingStatus = (status: WaitingListStatus): boolean =>
  (WAITING_ENTRY_STATUSES as readonly WaitingListStatus[]).includes(status);
