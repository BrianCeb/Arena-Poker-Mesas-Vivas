import prisma from "../lib/prisma";
import { broadcastTablesChanged } from "../lib/realtime";
import { getLastCutoff } from "../lib/endOfDay";
import { activeStatusFilter } from "../lib/waitingListStatus";
import { WaitingListStatus } from "@prisma/client";

// ─────────────────────────────────────────────────────────────
// Cierre de jornada de las 06:00
// ─────────────────────────────────────────────────────────────
//
// A las 06:00 el casino cierra y no queda nadie en las mesas: toda
// inscripción activa (ANOTADO, PRESENTE, SENTADO) creada antes del
// último corte pasa a EXPIRADO. No se borra nada: queda el historial.
//
// Las mesas NO se cierran (decisión del 4/12): quedan ABIERTAS y vacías
// para que se anote la gente del día siguiente. No se toca
// `casino_tables.status` ni `TableStatusHistory`. Esto funciona sin
// cambios porque "Armando mesa" / "En juego" / "completa" no son estados
// persistidos: se derivan en vivo de los contadores (ver
// `tableService.listTables`), así que vaciar la lista alcanza para que
// la mesa vuelva a mostrarse como "Armando mesa" con 0 jugadores.
//
// El cálculo del horario está en lib/endOfDay.ts (función pura).

export const END_OF_DAY_ACTION = "END_OF_DAY_CLOSE";
export const END_OF_DAY_ENTITY_TYPE = "EndOfDayRun";

export interface EndOfDayResult {
  /** El corte usado. Todo lo activo creado antes de este instante venció. */
  cutoff: Date;
  /** Cuántas inscripciones pasaron a EXPIRADO. 0 = no había nada que vencer. */
  expiredCount: number;
  /** Desglose por estado previo. Los SENTADO son los que quedaron sin cash-out. */
  byStatus: Partial<Record<WaitingListStatus, number>>;
  /** Desglose por mesa, para que el registro de auditoría sea legible. */
  byTable: Array<{ tableId: string; tableName: string; count: number }>;
}

/**
 * Corre el cierre de jornada. Devuelve qué se venció, para que quien lo
 * llame pueda loguearlo.
 *
 * `now` es parámetro para poder testearlo sin tocar el reloj del
 * sistema. En producción se llama sin argumentos.
 *
 * **Es idempotente.** El filtro es `createdAt < corte`, así que una
 * segunda corrida no encuentra nada: las inscripciones de la corrida
 * anterior ya están en EXPIRADO, y las nuevas (posteriores al corte) no
 * entran en el filtro. Esto importa porque el job también corre al
 * arrancar el backend: sin esta propiedad, cada reinicio del servidor
 * ensuciaría la auditoría y volvería a emitir eventos.
 *
 * Cuando no hay nada que vencer NO escribe auditoría ni emite eventos:
 * la corrida es un no-op completo.
 */
export async function runEndOfDayClose(now: Date = new Date()): Promise<EndOfDayResult> {
  const cutoff = getLastCutoff(now);

  const result = await prisma.$transaction(
    async (tx) => {
      // Se leen primero las inscripciones a vencer, por dos razones: hace
      // falta el detalle (estado previo y mesa) para el registro de
      // auditoría, y permite que el updateMany apunte a ids concretos en
      // vez de repetir el filtro, así se vence exactamente lo que se leyó.
      const toExpire = await tx.waitingListEntry.findMany({
        where: {
          status: { in: activeStatusFilter() },
          createdAt: { lt: cutoff },
        },
        select: {
          id: true,
          status: true,
          tableId: true,
          table: { select: { name: true } },
        },
      });

      if (toExpire.length === 0) {
        return { cutoff, expiredCount: 0, byStatus: {}, byTable: [] } satisfies EndOfDayResult;
      }

      const byStatus: Partial<Record<WaitingListStatus, number>> = {};
      const porMesa = new Map<string, { tableId: string; tableName: string; count: number }>();
      for (const e of toExpire) {
        byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
        const yaVisto = porMesa.get(e.tableId);
        if (yaVisto) {
          yaVisto.count++;
        } else {
          porMesa.set(e.tableId, { tableId: e.tableId, tableName: e.table.name, count: 1 });
        }
      }
      const byTable = [...porMesa.values()].sort((a, b) =>
        a.tableName.localeCompare(b.tableName)
      );

      const updated = await tx.waitingListEntry.updateMany({
        where: {
          id: { in: toExpire.map((e) => e.id) },
          // El filtro de estado NO es redundante con el findMany de
          // arriba: es la guarda contra dos corridas concurrentes. Puede
          // pasar si el server arranca exactamente a las 06:00 (la
          // corrida de arranque y el cron se solapan) o si pm2 levanta
          // mas de una instancia. Sin esto, la segunda corrida volveria
          // a "vencer" filas ya vencidas y escribiria una auditoria
          // duplicada.
          status: { in: activeStatusFilter() },
        },
        data: {
          status: "EXPIRADO",
          // `leftAt` es el CORTE, no el momento en que corrió el job. Si el
          // server estuvo caído y esto corre a las 09:00, la jornada igual
          // terminó a las 06:00 cuando cerró el casino. Además hace que el
          // resultado no dependa de cuándo se ejecutó.
          leftAt: cutoff,
        },
      });

      // Si otra corrida se adelanto y las vencio todas, no hay nada que
      // auditar: se corta aca y la corrida queda como no-op.
      if (updated.count === 0) {
        return { cutoff, expiredCount: 0, byStatus: {}, byTable: [] } satisfies EndOfDayResult;
      }

      // No se toca cashOutAmount / cashOutAt: al vencer automáticamente no
      // hay a quién preguntarle el cash-out. Los SENTADO que vencen quedan
      // sin monto registrado — el job es la red de seguridad para lo que
      // el staff se olvidó de cerrar a mano. Por eso el desglose por
      // estado va en la auditoría: deja rastro de cuántos quedaron así.
      await tx.auditLog.create({
        data: {
          // actorId null = sistema. El front ya lo muestra como "Sistema"
          // (ver AdminAuditLog.tsx), no hace falta un usuario sistema.
          actorId: null,
          action: END_OF_DAY_ACTION,
          entityType: END_OF_DAY_ENTITY_TYPE,
          // El corte como id: identifica la jornada que se cerró y hace
          // que el registro sea rastreable.
          entityId: cutoff.toISOString(),
          newState: {
            cutoff: cutoff.toISOString(),
            expiredCount: updated.count,
            byStatus,
            byTable,
          },
        },
      });

      return {
        cutoff,
        // El count de la base es la verdad. El desglose sale del snapshot
        // leido antes, asi que en un solapamiento PARCIAL (otra corrida
        // vencio algunas pero no todas, algo muy improbable) el desglose
        // podria sobrecontar respecto de expiredCount. Afecta solo el
        // detalle del registro de auditoria, nunca la integridad de los
        // datos.
        expiredCount: updated.count,
        byStatus,
        byTable,
      } satisfies EndOfDayResult;
    },
    {
      // El default de Prisma para transacciones interactivas es 5000 ms y
      // NO alcanza. Encontrado probando contra la base real: en un
      // arranque en frio el primer query tardo 5818 ms (conexion +
      // compilacion del query) y la transaccion expiro antes del
      // updateMany, con P2028 "Transaction already closed".
      //
      // Importa en produccion justamente porque este job tambien corre AL
      // ARRANCAR EL BACKEND, que es el caso de arranque en frio por
      // definicion. El trabajo en si es minimo (decenas de filas como
      // maximo: 3 mesas x 9 jugadores), asi que un timeout holgado no
      // tiene contra: no es que se pueda alargar por volumen.
      maxWait: 10_000,
      timeout: 30_000,
    }
  );

  // Fuera de la transacción: recién cuando se commiteó tiene sentido
  // avisarle a los clientes. Si no venció nada, no hay nada que avisar.
  if (result.expiredCount > 0) {
    broadcastTablesChanged();
  }

  return result;
}
