// ─────────────────────────────────────────────────────────────
// Cierre de jornada de las 06:00
// ─────────────────────────────────────────────────────────────
//
// A las 06:00 el casino cierra y no queda nadie en las mesas: toda
// inscripción activa (ANOTADO, PRESENTE, SENTADO) pasa a EXPIRADO. Las
// mesas NO se cierran: quedan abiertas y vacías para que se anote la
// gente del día siguiente.
//
// Acá vive solo el cálculo del horario, que es función pura y por eso se
// puede testear sin base de datos. La lógica que toca la base está en
// services/endOfDayService.ts.

/**
 * Hora del cierre, en hora local de Argentina.
 * La apertura oficial de las mesas es a las 14:00, pero eso es
 * informativo y no afecta este cálculo: anotarse está habilitado a
 * cualquier hora.
 */
export const CUTOFF_HOUR_ART = 6;

/**
 * Argentina está en UTC-3 todo el año: no aplica horario de verano desde
 * 2009. Por eso las 06:00 ART son siempre las 09:00 UTC y el cálculo se
 * puede hacer con un offset fijo, sin depender de la base de datos de
 * zonas horarias.
 *
 * ⚠️ SI ARGENTINA VUELVE A APLICAR HORARIO DE VERANO, esta constante
 * deja de ser correcta durante los meses afectados y hay que pasar el
 * cálculo a algo consciente de la zona horaria (`Intl.DateTimeFormat`
 * con `timeZone: "America/Argentina/Buenos_Aires"`, que usa la base de
 * zonas de ICU y sí sigue los cambios). Ojo con esto: el scheduler de
 * node-cron SÍ usa la zona horaria por nombre, así que en ese escenario
 * el cron y esta función dejarían de coincidir — el cron dispararía a
 * las 06:00 locales y esta función calcularía un corte de una hora
 * antes o después. El síntoma sería que el cierre deja sin vencer las
 * inscripciones de la última hora.
 */
export const ARGENTINA_UTC_OFFSET_HOURS = -3;

/** Las 06:00 de Argentina expresadas en UTC. */
export const CUTOFF_HOUR_UTC = CUTOFF_HOUR_ART - ARGENTINA_UTC_OFFSET_HOURS; // 9

/**
 * Devuelve el instante del ÚLTIMO corte de las 06:00 ocurrido en o antes
 * de `now`. Es el límite que usa el cierre de jornada: se vence toda
 * inscripción activa creada ANTES de este instante.
 *
 * Ejemplos (hora de Argentina):
 *   - `now` = 10/12 03:00 (de madrugada, el corte de hoy todavía no
 *     llegó) -> 09/12 06:00
 *   - `now` = 10/12 06:00 (justo en el corte) -> 10/12 06:00
 *   - `now` = 10/12 23:00 (ya pasó el corte de hoy) -> 10/12 06:00
 *
 * Función pura: no lee el reloj ni muta el `Date` que recibe.
 *
 * El corte es inclusivo respecto de sí mismo: cuando `now` es
 * exactamente las 06:00, devuelve ese mismo instante, no el del día
 * anterior. Combinado con el filtro `createdAt < corte` del servicio,
 * eso significa que una inscripción creada exactamente a las 06:00:00
 * NO se vence en esa corrida — queda para la del día siguiente. Es la
 * decisión menos sorpresiva: nadie pierde su lugar en el mismo
 * instante en que se anotó.
 */
export function getLastCutoff(now: Date): Date {
  // Se arma el corte del MISMO día UTC que `now`. Como el corte cae a
  // las 09:00 UTC y el día UTC arranca a las 21:00 ART del día anterior,
  // no hay riesgo de que el corte del día UTC corresponda a otro día
  // local: entre las 00:00 y las 09:00 UTC (21:00 y 06:00 ART) el corte
  // de hoy todavía no ocurrió, y el `if` de abajo retrocede un día.
  const cutoff = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      CUTOFF_HOUR_UTC,
      0,
      0,
      0
    )
  );

  // Si el corte de hoy todavía no llegó, el último fue el de ayer.
  // setUTCDate maneja solo el cambio de mes y de año (restarle 1 al día
  // 1 de marzo da el último día de febrero, bisiesto incluido).
  if (cutoff.getTime() > now.getTime()) {
    cutoff.setUTCDate(cutoff.getUTCDate() - 1);
  }

  return cutoff;
}
