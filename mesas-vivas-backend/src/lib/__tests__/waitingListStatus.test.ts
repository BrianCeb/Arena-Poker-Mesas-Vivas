// Va en: src/lib/__tests__/waitingListStatus.test.ts
//
// Tests de la definición compartida de "inscripción activa". No tocan
// base de datos ni Prisma: son constantes puras.
//
// Estos tests NO son decorativos. La lista de estados activos tiene que
// coincidir con las expresiones de unicidad parcial de MariaDB (los
// triggers de `active_per_table_key` y la columna generada `seated_key`,
// ver la migración `mysql_partial_unique_workaround`). Si alguien agrega
// un estado nuevo al enum y lo clasifica mal, la app y la base dejan de
// opinar lo mismo sobre quién está anotado — y la base deja pasar
// inscripciones duplicadas, o bloquea anotarse a alguien que ya no
// debería estar bloqueado.
//
// Al agregar un estado a WaitingListStatus hay que sumarlo acá, en la
// lista de activos o en la de inactivos. El test de cobertura del final
// falla si alguien agrega un estado y se olvida de clasificarlo.
import { describe, it, expect } from "vitest";
import { WaitingListStatus } from "@prisma/client";
import {
  ACTIVE_ENTRY_STATUSES,
  WAITING_ENTRY_STATUSES,
  activeStatusFilter,
  waitingStatusFilter,
  isActiveStatus,
  isWaitingStatus,
} from "../waitingListStatus";

// La clasificación esperada, escrita a mano a propósito: si se derivara
// de las constantes que estamos testeando, el test no probaría nada.
const ACTIVOS: WaitingListStatus[] = ["ANOTADO", "PRESENTE", "SENTADO"];
const INACTIVOS: WaitingListStatus[] = ["RETIRADO", "CANCELADO_ADMIN", "EXPIRADO"];

describe("ACTIVE_ENTRY_STATUSES", () => {
  it("son exactamente ANOTADO, PRESENTE y SENTADO, en ese orden", () => {
    expect(activeStatusFilter()).toEqual(["ANOTADO", "PRESENTE", "SENTADO"]);
  });

  it("coincide con el IN (...) de los triggers de active_per_table_key", () => {
    // Si este test falla, hay que revisar si corresponde una migración
    // manual nueva que recree los 2 triggers con la lista actualizada.
    expect([...ACTIVE_ENTRY_STATUSES].sort()).toEqual(
      ["ANOTADO", "PRESENTE", "SENTADO"].sort()
    );
  });

  it("devuelve un array nuevo en cada llamada, para que nadie mute la constante", () => {
    const a = activeStatusFilter();
    a.push("RETIRADO");
    expect(activeStatusFilter()).toEqual(["ANOTADO", "PRESENTE", "SENTADO"]);
  });
});

describe("WAITING_ENTRY_STATUSES", () => {
  it("son exactamente ANOTADO y PRESENTE, en ese orden", () => {
    expect(waitingStatusFilter()).toEqual(["ANOTADO", "PRESENTE"]);
  });

  it("es un subconjunto estricto de las activas: le falta solo SENTADO", () => {
    const soloEnActivas = ACTIVE_ENTRY_STATUSES.filter(
      (s) => !(WAITING_ENTRY_STATUSES as readonly WaitingListStatus[]).includes(s)
    );
    expect(soloEnActivas).toEqual(["SENTADO"]);
  });
});

describe("isActiveStatus", () => {
  it.each(ACTIVOS)("%s cuenta como inscripción activa", (status) => {
    expect(isActiveStatus(status)).toBe(true);
  });

  it.each(INACTIVOS)("%s NO cuenta como inscripción activa", (status) => {
    expect(isActiveStatus(status)).toBe(false);
  });

  it("EXPIRADO es inactivo: es lo que permite anotarse de nuevo al día siguiente", () => {
    // El cierre de jornada de las 06:00 pasa todo lo activo a EXPIRADO.
    // Si EXPIRADO contara como activo, una inscripción vencida seguiría
    // bloqueando a esa persona para anotarse al día siguiente.
    expect(isActiveStatus("EXPIRADO")).toBe(false);
  });
});

describe("isWaitingStatus", () => {
  it.each(["ANOTADO", "PRESENTE"] as WaitingListStatus[])(
    "%s está esperando",
    (status) => {
      expect(isWaitingStatus(status)).toBe(true);
    }
  );

  it("SENTADO NO está esperando, aunque sí es activo", () => {
    // Esta distinción es la razón de que existan 2 constantes y no 1:
    // seatFromWaitingList tiene que rechazar a alguien ya SENTADO,
    // mientras removeEntry tiene que aceptarlo.
    expect(isWaitingStatus("SENTADO")).toBe(false);
    expect(isActiveStatus("SENTADO")).toBe(true);
  });

  it.each(INACTIVOS)("%s NO está esperando", (status) => {
    expect(isWaitingStatus(status)).toBe(false);
  });
});

describe("cobertura del enum", () => {
  it("todo estado de WaitingListStatus está clasificado como activo o inactivo", () => {
    // Red de seguridad: si alguien agrega un estado al enum y no lo
    // clasifica, este test falla y lo obliga a decidir — y a revisar si
    // hace falta tocar los triggers de MariaDB.
    const todos = Object.values(WaitingListStatus).sort();
    const clasificados = [...ACTIVOS, ...INACTIVOS].sort();
    expect(todos).toEqual(clasificados);
  });
});
