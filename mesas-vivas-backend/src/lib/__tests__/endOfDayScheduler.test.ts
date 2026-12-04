// Va en: src/lib/__tests__/endOfDayScheduler.test.ts
//
// Tests de la programación del cierre de jornada. Se mockean node-cron y
// el servicio: acá no se testea QUÉ hace el cierre (eso está en
// services/__tests__/endOfDayService.test.ts), sino CUÁNDO se dispara y
// que un fallo no tumbe el backend.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("node-cron", () => ({
  default: { schedule: vi.fn() },
}));
vi.mock("../../services/endOfDayService", () => ({
  runEndOfDayClose: vi.fn(),
}));

import cron from "node-cron";
import { runEndOfDayClose } from "../../services/endOfDayService";
import {
  startEndOfDayScheduler,
  END_OF_DAY_CRON,
  END_OF_DAY_TIMEZONE,
} from "../endOfDayScheduler";

const resultado = (expiredCount: number, byStatus: any = {}) => ({
  cutoff: new Date("2026-12-10T09:00:00.000Z"),
  expiredCount,
  byStatus,
  byTable: expiredCount ? [{ tableId: "t1", tableName: "Mesa 1", count: expiredCount }] : [],
});

/** Dispara el callback que el scheduler le registró a node-cron. */
const dispararCron = () => (cron.schedule as any).mock.calls[0][1]();

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(runEndOfDayClose).mockResolvedValue(resultado(0) as any);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startEndOfDayScheduler — cuándo se dispara", () => {
  it("programa el cron a las 06:00 en la zona de Argentina", async () => {
    startEndOfDayScheduler();

    expect(cron.schedule).toHaveBeenCalledTimes(1);
    const [expresion, , opciones] = (cron.schedule as any).mock.calls[0];
    expect(expresion).toBe("0 6 * * *");
    expect(expresion).toBe(END_OF_DAY_CRON);
    // La zona va POR NOMBRE, no con un offset fijo: así node-cron usa la
    // base de zonas horarias del sistema.
    expect(opciones).toEqual({ timezone: "America/Argentina/Buenos_Aires" });
    expect(opciones.timezone).toBe(END_OF_DAY_TIMEZONE);
  });

  it("corre el cierre AL ARRANCAR, para recuperar la corrida si el server estaba caído a las 06:00", async () => {
    startEndOfDayScheduler();
    // La corrida de arranque es fire-and-forget; se espera un tick.
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalledTimes(1));
  });

  it("vuelve a correr el cierre cuando dispara el cron", async () => {
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalledTimes(1));

    await dispararCron();
    expect(runEndOfDayClose).toHaveBeenCalledTimes(2);
  });

  it("no le pasa ningún `now` al servicio: usa el reloj real", async () => {
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalled());
    expect(vi.mocked(runEndOfDayClose).mock.calls[0]).toEqual([]);
  });
});

describe("startEndOfDayScheduler — tolerancia a fallos", () => {
  it("si el cierre falla al arrancar, NO propaga el error (el backend tiene que levantar igual)", async () => {
    vi.mocked(runEndOfDayClose).mockRejectedValue(new Error("se cayó la base"));

    // Si esto tirara, el arranque del server se rompería.
    expect(() => startEndOfDayScheduler()).not.toThrow();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
  });

  it("si el cierre falla en el cron, tampoco propaga: lo loguea y sigue programado", async () => {
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalledTimes(1));

    vi.mocked(runEndOfDayClose).mockRejectedValueOnce(new Error("timeout"));
    // El callback del cron devuelve la promesa de `correr`, que nunca
    // rechaza porque atrapa todo adentro.
    await expect(dispararCron()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();

    // Y la siguiente corrida funciona normal: el fallo no dejó el
    // candado de concurrencia trabado.
    vi.mocked(runEndOfDayClose).mockResolvedValueOnce(resultado(3) as any);
    await dispararCron();
    expect(runEndOfDayClose).toHaveBeenCalledTimes(3);
  });
});

describe("startEndOfDayScheduler — qué loguea", () => {
  it("avisa cuando no hubo nada que vencer", async () => {
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalled());

    const logs = vi.mocked(console.log).mock.calls.flat().join(" ");
    expect(logs).toContain("nada que vencer");
  });

  it("informa cuántas vencieron, por estado y por mesa", async () => {
    vi.mocked(runEndOfDayClose).mockResolvedValue(
      resultado(5, { ANOTADO: 2, PRESENTE: 1, SENTADO: 2 }) as any
    );
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalled());

    const logs = vi.mocked(console.log).mock.calls.flat().join(" ");
    expect(logs).toContain("5 inscripciones vencidas");
    expect(logs).toContain("Mesa 1: 5");
    expect(logs).toContain("SENTADO: 2");
  });

  it("avisa aparte, como warning, cuántos SENTADO vencieron sin cash-out", async () => {
    // Son los que el staff no retiró a mano antes del cierre: vale la
    // pena que se vea en el log del server.
    vi.mocked(runEndOfDayClose).mockResolvedValue(
      resultado(4, { ANOTADO: 1, SENTADO: 3 }) as any
    );
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalled());

    const warns = vi.mocked(console.warn).mock.calls.flat().join(" ");
    expect(warns).toContain("3");
    expect(warns).toContain("sin cash-out");
  });

  it("no emite el warning de cash-out si no venció ningún SENTADO", async () => {
    vi.mocked(runEndOfDayClose).mockResolvedValue(
      resultado(2, { ANOTADO: 2 }) as any
    );
    startEndOfDayScheduler();
    await vi.waitFor(() => expect(runEndOfDayClose).toHaveBeenCalled());

    expect(console.warn).not.toHaveBeenCalled();
  });
});
