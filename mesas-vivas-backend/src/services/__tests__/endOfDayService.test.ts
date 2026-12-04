// Va en: src/services/__tests__/endOfDayService.test.ts
//
// Tests del cierre de jornada de las 06:00, con Prisma mockeado (no toca
// ninguna base real). El cálculo del horario se testea aparte en
// lib/__tests__/endOfDay.test.ts; acá se testea qué hace el servicio con
// ese horario.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.mock("../../lib/prisma");
vi.mock("../../lib/realtime", () => ({
  broadcastTablesChanged: vi.fn(),
}));

import prismaDefault from "../../lib/prisma";
import { broadcastTablesChanged } from "../../lib/realtime";
import {
  runEndOfDayClose,
  END_OF_DAY_ACTION,
  END_OF_DAY_ENTITY_TYPE,
} from "../endOfDayService";

const prismaMock = prismaDefault as unknown as DeepMockProxy<PrismaClient>;

// 10/12/2026 14:00 de Argentina (= 17:00 UTC). El corte correspondiente
// es ese mismo día a las 06:00 ART, o sea 09:00 UTC.
const NOW = new Date(Date.UTC(2026, 11, 10, 17, 0, 0, 0));
const CUTOFF = new Date(Date.UTC(2026, 11, 10, 9, 0, 0, 0));

const MESA_1 = { id: "mesa-1", name: "Mesa 1" };
const MESA_2 = { id: "mesa-2", name: "Mesa 2" };

/** Una inscripción como la devuelve el `select` del servicio. */
const entrada = (id: string, status: string, mesa: { id: string; name: string }) => ({
  id,
  status,
  tableId: mesa.id,
  table: { name: mesa.name },
});

beforeEach(() => {
  vi.clearAllMocks();
  // El mock de Prisma no ejecuta el callback de una transacción
  // interactiva, así que se lo hace correr a mano pasándole el mismo
  // mock como `tx`.
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock));
});

describe("runEndOfDayClose — cuando no hay nada que vencer", () => {
  beforeEach(() => {
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([] as any);
  });

  it("devuelve expiredCount 0 y los desgloses vacíos", async () => {
    const r = await runEndOfDayClose(NOW);
    expect(r.expiredCount).toBe(0);
    expect(r.byStatus).toEqual({});
    expect(r.byTable).toEqual([]);
    expect(r.cutoff).toEqual(CUTOFF);
  });

  it("NO escribe auditoría: una corrida vacía no tiene que ensuciar el historial", async () => {
    await runEndOfDayClose(NOW);
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  });

  it("NO emite eventos de tiempo real", async () => {
    await runEndOfDayClose(NOW);
    expect(broadcastTablesChanged).not.toHaveBeenCalled();
  });

  it("NO actualiza ninguna inscripción", async () => {
    await runEndOfDayClose(NOW);
    expect(prismaMock.waitingListEntry.updateMany).not.toHaveBeenCalled();
  });
});

describe("runEndOfDayClose — a quién busca para vencer", () => {
  it("busca solo las ACTIVAS creadas ANTES del corte", async () => {
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([] as any);
    await runEndOfDayClose(NOW);

    expect(prismaMock.waitingListEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ["ANOTADO", "PRESENTE", "SENTADO"] },
          createdAt: { lt: CUTOFF },
        },
      })
    );
  });
});

describe("runEndOfDayClose — cuando hay inscripciones que vencer", () => {
  const A_VENCER = [
    entrada("e1", "ANOTADO", MESA_1),
    entrada("e2", "SENTADO", MESA_1),
    entrada("e3", "PRESENTE", MESA_1),
    entrada("e4", "SENTADO", MESA_2),
    entrada("e5", "ANOTADO", MESA_2),
  ];

  beforeEach(() => {
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce(A_VENCER as any);
    prismaMock.waitingListEntry.updateMany.mockResolvedValueOnce({ count: 5 } as any);
  });

  it("las pasa a EXPIRADO apuntando a los ids que leyó", async () => {
    await runEndOfDayClose(NOW);

    expect(prismaMock.waitingListEntry.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["e1", "e2", "e3", "e4", "e5"] },
        // El filtro de estado es la guarda contra dos corridas
        // concurrentes: si otra ya las venció, esta no matchea nada.
        status: { in: ["ANOTADO", "PRESENTE", "SENTADO"] },
      },
      data: { status: "EXPIRADO", leftAt: CUTOFF },
    });
  });

  it("usa el CORTE como leftAt, no el momento en que corrió el job", async () => {
    // Si el server estuvo caído, el job puede correr a las 09:00 pero la
    // jornada terminó a las 06:00. Además hace el resultado
    // independiente de cuándo se ejecutó.
    await runEndOfDayClose(NOW);
    const data = (prismaMock.waitingListEntry.updateMany as any).mock.calls[0][0].data;
    expect(data.leftAt).toEqual(CUTOFF);
    expect(data.leftAt).not.toEqual(NOW);
  });

  it("NO toca el cash-out: al vencer automáticamente no hay a quién preguntárselo", async () => {
    await runEndOfDayClose(NOW);
    const data = (prismaMock.waitingListEntry.updateMany as any).mock.calls[0][0].data;
    expect(data).not.toHaveProperty("cashOutAmount");
    expect(data).not.toHaveProperty("cashOutAt");
  });

  it("NO cierra las mesas (decisión del 4/12: quedan abiertas y vacías)", async () => {
    await runEndOfDayClose(NOW);
    expect(prismaMock.casinoTable.update).not.toHaveBeenCalled();
    expect(prismaMock.casinoTable.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.tableStatusHistory.create).not.toHaveBeenCalled();
  });

  it("desglosa por estado previo, dejando ver cuántos SENTADO quedaron sin cash-out", async () => {
    const r = await runEndOfDayClose(NOW);
    expect(r.expiredCount).toBe(5);
    expect(r.byStatus).toEqual({ ANOTADO: 2, PRESENTE: 1, SENTADO: 2 });
  });

  it("agrupa por mesa y ordena por nombre", async () => {
    const r = await runEndOfDayClose(NOW);
    expect(r.byTable).toEqual([
      { tableId: "mesa-1", tableName: "Mesa 1", count: 3 },
      { tableId: "mesa-2", tableName: "Mesa 2", count: 2 },
    ]);
  });

  it("escribe un registro de auditoría con actor = sistema", async () => {
    await runEndOfDayClose(NOW);

    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
      data: {
        actorId: null,
        action: END_OF_DAY_ACTION,
        entityType: END_OF_DAY_ENTITY_TYPE,
        entityId: CUTOFF.toISOString(),
        newState: {
          cutoff: CUTOFF.toISOString(),
          expiredCount: 5,
          byStatus: { ANOTADO: 2, PRESENTE: 1, SENTADO: 2 },
          byTable: [
            { tableId: "mesa-1", tableName: "Mesa 1", count: 3 },
            { tableId: "mesa-2", tableName: "Mesa 2", count: 2 },
          ],
        },
      },
    });
  });

  it("emite el evento de tiempo real una sola vez", async () => {
    await runEndOfDayClose(NOW);
    expect(broadcastTablesChanged).toHaveBeenCalledTimes(1);
  });

  it("hace todo adentro de una transacción", async () => {
    await runEndOfDayClose(NOW);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("le pasa a la transacción un timeout mayor al default de 5 s de Prisma", async () => {
    // Regresión: con el default de 5000 ms esto fallaba con P2028
    // "Transaction already closed". Encontrado probando contra la base
    // real: en un arranque en frío el primer query tardó 5818 ms y la
    // transacción expiraba antes del updateMany. Importa porque el job
    // también corre al arrancar el backend, que es el caso de arranque
    // en frío por definición.
    await runEndOfDayClose(NOW);
    const opciones = (prismaMock.$transaction as any).mock.calls[0][1];
    expect(opciones).toBeDefined();
    expect(opciones.timeout).toBeGreaterThan(5000);
    expect(opciones.maxWait).toBeGreaterThan(0);
  });
});

describe("runEndOfDayClose — carrera entre dos corridas concurrentes", () => {
  it("si otra corrida ya las venció (updateMany no matchea nada), no audita ni emite", async () => {
    // Pasa si el server arranca exactamente a las 06:00 y la corrida de
    // arranque se solapa con la del cron, o si pm2 levanta dos
    // instancias. El findMany trae las filas, pero para cuando llega el
    // updateMany ya están en EXPIRADO y el filtro de estado no matchea.
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([
      entrada("e1", "ANOTADO", MESA_1),
    ] as any);
    prismaMock.waitingListEntry.updateMany.mockResolvedValueOnce({ count: 0 } as any);

    const r = await runEndOfDayClose(NOW);

    expect(r.expiredCount).toBe(0);
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(broadcastTablesChanged).not.toHaveBeenCalled();
  });

  it("el expiredCount que reporta es el count de la base, no el del snapshot leído", async () => {
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([
      entrada("e1", "ANOTADO", MESA_1),
      entrada("e2", "SENTADO", MESA_1),
    ] as any);
    // La base dice que actualizó 1 sola: otra corrida se llevó la otra.
    prismaMock.waitingListEntry.updateMany.mockResolvedValueOnce({ count: 1 } as any);

    const r = await runEndOfDayClose(NOW);
    expect(r.expiredCount).toBe(1);
  });
});

describe("runEndOfDayClose — idempotencia", () => {
  it("la segunda corrida no hace nada, porque ya no queda nada anterior al corte", async () => {
    // Primera corrida: vence una.
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([
      entrada("e1", "ANOTADO", MESA_1),
    ] as any);
    prismaMock.waitingListEntry.updateMany.mockResolvedValueOnce({ count: 1 } as any);
    const primera = await runEndOfDayClose(NOW);
    expect(primera.expiredCount).toBe(1);

    // Segunda corrida con el mismo `now`: la de antes ya está en
    // EXPIRADO, así que el filtro no la vuelve a traer.
    prismaMock.waitingListEntry.findMany.mockResolvedValueOnce([] as any);
    const segunda = await runEndOfDayClose(NOW);

    expect(segunda.expiredCount).toBe(0);
    // Una sola auditoría y un solo evento en total, de la primera.
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(1);
    expect(broadcastTablesChanged).toHaveBeenCalledTimes(1);
  });

  it("usa el mismo corte para dos `now` distintos de la misma jornada", async () => {
    prismaMock.waitingListEntry.findMany.mockResolvedValue([] as any);

    const aLas14 = await runEndOfDayClose(new Date(Date.UTC(2026, 11, 10, 17)));
    const aLas23 = await runEndOfDayClose(new Date(Date.UTC(2026, 11, 11, 2)));

    expect(aLas14.cutoff).toEqual(CUTOFF);
    expect(aLas23.cutoff).toEqual(CUTOFF);
  });
});
