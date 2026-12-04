// Va en: src/lib/__tests__/endOfDay.test.ts
//
// Tests de getLastCutoff, el cálculo del horario del cierre de jornada.
// Función pura: no tocan base de datos ni reloj del sistema.
//
// Todas las fechas se escriben en hora de ARGENTINA con el helper `art`,
// porque es como razona el casino ("el corte de las 6 de la mañana").
// El helper traduce a UTC, que es lo que la función maneja internamente.
import { describe, it, expect } from "vitest";
import { getLastCutoff, CUTOFF_HOUR_UTC, CUTOFF_HOUR_ART } from "../endOfDay";

/**
 * Construye un Date a partir de componentes en hora de Argentina
 * (UTC-3). `mes` va de 1 a 12, para que los casos se lean como fechas
 * normales y no con el mes corrido de JavaScript.
 */
function art(
  año: number, mes: number, día: number,
  hora = 0, minuto = 0, segundo = 0, ms = 0
): Date {
  return new Date(Date.UTC(año, mes - 1, día, hora + 3, minuto, segundo, ms));
}

/** Para que los mensajes de error se lean en hora de Argentina. */
const enART = (d: Date) =>
  new Date(d.getTime() - 3 * 60 * 60 * 1000).toISOString().replace("Z", " (ART)");

describe("constantes", () => {
  it("el corte es a las 06:00 de Argentina, que son las 09:00 UTC", () => {
    expect(CUTOFF_HOUR_ART).toBe(6);
    expect(CUTOFF_HOUR_UTC).toBe(9);
  });
});

describe("getLastCutoff — los 4 casos del plan", () => {
  it("ANTES de las 6 (madrugada): el último corte fue el de AYER", () => {
    // 03:00 de la madrugada del 10/12: el corte de las 6 de hoy todavía
    // no llegó, así que la jornada en curso arrancó ayer a las 6.
    expect(getLastCutoff(art(2026, 12, 10, 3))).toEqual(art(2026, 12, 9, 6));
  });

  it("DESPUÉS de las 6: el último corte fue el de HOY", () => {
    expect(getLastCutoff(art(2026, 12, 10, 14))).toEqual(art(2026, 12, 10, 6));
  });

  it("JUSTO a las 6: devuelve ese mismo instante, no el de ayer", () => {
    const justoEnElCorte = art(2026, 12, 10, 6, 0, 0, 0);
    expect(getLastCutoff(justoEnElCorte)).toEqual(justoEnElCorte);
  });

  it("CAMBIO DE MES: 1 de marzo de madrugada cae en el 28 de febrero", () => {
    expect(getLastCutoff(art(2027, 3, 1, 3))).toEqual(art(2027, 2, 28, 6));
  });
});

describe("getLastCutoff — bordes alrededor del corte", () => {
  it("un milisegundo ANTES de las 6 todavía corresponde al corte de ayer", () => {
    expect(getLastCutoff(art(2026, 12, 10, 5, 59, 59, 999))).toEqual(
      art(2026, 12, 9, 6)
    );
  });

  it("un milisegundo DESPUÉS de las 6 ya corresponde al corte de hoy", () => {
    expect(getLastCutoff(art(2026, 12, 10, 6, 0, 0, 1))).toEqual(
      art(2026, 12, 10, 6)
    );
  });

  it("a las 23:00, que en UTC ya es el día siguiente, usa el corte de HOY", () => {
    // Caso trampa: 23:00 ART del 10/12 son las 02:00 UTC del 11/12. Si
    // el cálculo se hiciera ingenuamente sobre el día UTC, daría el
    // corte del 11 (que todavía no ocurrió) o se iría de día.
    expect(getLastCutoff(art(2026, 12, 10, 23))).toEqual(art(2026, 12, 10, 6));
  });

  it("a las 21:00, el instante exacto en que cambia el día UTC", () => {
    expect(getLastCutoff(art(2026, 12, 10, 21))).toEqual(art(2026, 12, 10, 6));
  });
});

describe("getLastCutoff — cambios de mes y de año", () => {
  it("año bisiesto: 1 de marzo de 2028 de madrugada cae en el 29 de febrero", () => {
    expect(getLastCutoff(art(2028, 3, 1, 3))).toEqual(art(2028, 2, 29, 6));
  });

  it("CAMBIO DE AÑO: 1 de enero de madrugada cae en el 31 de diciembre anterior", () => {
    expect(getLastCutoff(art(2027, 1, 1, 3))).toEqual(art(2026, 12, 31, 6));
  });

  it("1 de enero después de las 6 se queda en el 1 de enero", () => {
    expect(getLastCutoff(art(2027, 1, 1, 10))).toEqual(art(2027, 1, 1, 6));
  });

  it("primer día de un mes de 31 días", () => {
    expect(getLastCutoff(art(2027, 5, 1, 3))).toEqual(art(2027, 4, 30, 6));
  });
});

describe("getLastCutoff — propiedades que tienen que valer siempre", () => {
  it("no muta el Date que recibe", () => {
    const now = art(2026, 12, 10, 3);
    const copia = new Date(now.getTime());
    getLastCutoff(now);
    expect(now).toEqual(copia);
  });

  it("es idempotente: el corte de un corte es el mismo corte", () => {
    // Importante para el paso de 'correr al arrancar el backend': si el
    // job corre dos veces no tiene que mover el límite.
    const now = art(2026, 12, 10, 14);
    const corte = getLastCutoff(now);
    expect(getLastCutoff(corte)).toEqual(corte);
  });

  it("para 2000 instantes repartidos a lo largo de mas de un año y medio, el corte siempre cae a las 09:00 UTC en punto, nunca en el futuro y nunca a más de 24 h", () => {
    const inicio = Date.UTC(2026, 0, 1);
    const paso = (35 * 60 * 1000 + 17 * 1000) * 13; // paso irregular, para no caer siempre a la misma hora
    const UN_DIA = 24 * 60 * 60 * 1000;

    // Se acumulan las violaciones y se afirma una sola vez al final: con
    // un expect() por propiedad y por iteración, el test se volvía el
    // más lento de la suite sin ganar cobertura.
    const violaciones: string[] = [];

    for (let i = 0; i < 2000; i++) {
      const now = new Date(inicio + i * paso);
      const corte = getLastCutoff(now);
      const delta = now.getTime() - corte.getTime();

      if (
        corte.getUTCHours() !== CUTOFF_HOUR_UTC ||
        corte.getUTCMinutes() !== 0 ||
        corte.getUTCSeconds() !== 0 ||
        corte.getUTCMilliseconds() !== 0
      ) {
        violaciones.push(`${enART(now)} -> corte ${enART(corte)} no cae a las 06:00 ART en punto`);
      }
      if (delta < 0) {
        violaciones.push(`${enART(now)} -> corte ${enART(corte)} esta en el futuro`);
      }
      if (delta >= UN_DIA) {
        violaciones.push(`${enART(now)} -> corte ${enART(corte)} es de hace mas de 24 h`);
      }
    }

    expect(violaciones).toEqual([]);
  });
});
