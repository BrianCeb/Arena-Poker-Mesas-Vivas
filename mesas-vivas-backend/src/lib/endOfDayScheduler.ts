import cron from "node-cron";
import { runEndOfDayClose, EndOfDayResult } from "../services/endOfDayService";

// ─────────────────────────────────────────────────────────────
// Programación del cierre de jornada de las 06:00
// ─────────────────────────────────────────────────────────────
//
// El cierre corre en DOS momentos, por diseño:
//
//   1. Todos los días a las 06:00 (cron).
//   2. Al arrancar el backend, para recuperar la corrida si el server
//      estaba caído a las 06:00 (un deploy, un reinicio, un corte de luz).
//
// Que corra dos veces no es problema: `runEndOfDayClose` es idempotente
// (filtra por `createdAt < corte`), y cuando no hay nada que vencer no
// escribe auditoría ni emite eventos. Sin esa propiedad, cada reinicio
// del server ensuciaría el historial.

export const END_OF_DAY_CRON = "0 6 * * *";

/**
 * La zona se pasa POR NOMBRE, así node-cron usa la base de zonas
 * horarias del sistema y dispara a las 06:00 locales reales.
 *
 * ⚠️ Ojo con la inconsistencia latente: `getLastCutoff` (lib/endOfDay.ts)
 * calcula el corte con un offset FIJO de UTC-3. Hoy las dos cosas
 * coinciden porque Argentina no aplica horario de verano desde 2009. Si
 * volviera a aplicarlo, el cron dispararía a las 06:00 locales y
 * `getLastCutoff` calcularía un corte una hora corrida — el síntoma
 * sería que el cierre deja sin vencer las inscripciones de la última
 * hora. Está documentado también en lib/endOfDay.ts.
 */
export const END_OF_DAY_TIMEZONE = "America/Argentina/Buenos_Aires";

const LOG = "[cierre-jornada]";

/**
 * Evita que la corrida de arranque y la del cron se pisen si el server
 * levanta exactamente a las 06:00. Es una guarda dentro de ESTE proceso;
 * la guarda real contra dos procesos (pm2 en cluster) está en el
 * servicio, que filtra por estado en el `updateMany`.
 */
let corriendo = false;

function loguearResultado(origen: string, r: EndOfDayResult) {
  if (r.expiredCount === 0) {
    console.log(`${LOG} ${origen}: nada que vencer (corte ${r.cutoff.toISOString()}).`);
    return;
  }

  const porMesa = r.byTable.map((t) => `${t.tableName}: ${t.count}`).join(", ");
  const porEstado = Object.entries(r.byStatus)
    .map(([estado, n]) => `${estado}: ${n}`)
    .join(", ");

  console.log(
    `${LOG} ${origen}: ${r.expiredCount} inscripciones vencidas ` +
      `(corte ${r.cutoff.toISOString()}). Por estado -> ${porEstado}. Por mesa -> ${porMesa}. ` +
      `Las mesas quedan abiertas y vacías.`
  );

  const sentados = r.byStatus.SENTADO ?? 0;
  if (sentados > 0) {
    // Vale la pena que se vea en el log: son los que el staff no retiró
    // a mano antes del cierre, así que quedaron sin cash-out registrado.
    console.warn(
      `${LOG} ${origen}: ${sentados} de esas estaban SENTADO y vencieron sin cash-out registrado.`
    );
  }
}

async function correr(origen: string): Promise<void> {
  if (corriendo) {
    console.log(`${LOG} ${origen}: ya hay una corrida en curso, se omite.`);
    return;
  }
  corriendo = true;
  try {
    loguearResultado(origen, await runEndOfDayClose());
  } catch (err) {
    // A propósito NO se relanza: si el cierre falla, el backend tiene
    // que seguir funcionando igual. Las inscripciones viejas quedan
    // activas hasta la próxima corrida (mañana a las 06:00, o el próximo
    // reinicio), lo cual es molesto pero no rompe nada.
    console.error(`${LOG} ${origen}: falló el cierre de jornada.`, err);
  } finally {
    corriendo = false;
  }
}

/**
 * Programa el cierre diario y dispara la corrida de recuperación.
 *
 * La corrida de arranque es deliberadamente "fire and forget": no se
 * espera, así el server queda escuchando de inmediato. En un arranque en
 * frío la primera consulta a la base puede tardar varios segundos y no
 * tiene sentido demorar el arranque por algo que no bloquea nada.
 */
export function startEndOfDayScheduler(): void {
  // Se DEVUELVE la promesa (en vez de descartarla con `void`) para que
  // node-cron pueda esperarla: su coordinador de ejecuciones usa eso
  // para no solapar dos corridas del mismo task. `correr` nunca
  // rechaza —atrapa todo adentro—, asi que esto no genera un unhandled
  // rejection.
  cron.schedule(END_OF_DAY_CRON, () => correr("cron"), {
    timezone: END_OF_DAY_TIMEZONE,
  });
  console.log(
    `${LOG} programado "${END_OF_DAY_CRON}" (${END_OF_DAY_TIMEZONE}). ` +
      `Corriendo la recuperación de arranque...`
  );

  void correr("arranque");
}
