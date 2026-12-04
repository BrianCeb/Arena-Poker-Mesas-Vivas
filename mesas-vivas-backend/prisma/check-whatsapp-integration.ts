// Va en: prisma/check-whatsapp-integration.ts
//
// Se corre a mano:  npx tsx prisma/check-whatsapp-integration.ts
//
// NO es parte de `npm test`: toca la base de verdad. Los tests de
// vitest usan Prisma mockeado y por eso NO pueden ver lo que este
// script sí vio — encontró 2 bugs reales el 4/12:
//
//   1. La transacción del alta moría por el timeout de 5 s de Prisma en
//      un arranque en frío (8,7 s medidos).
//   2. Confirmó que las 2 claves de unicidad parcial quedan en NULL sin
//      documento, y que se recalculan al cargarlo al sentar.
//
// Crea sus propias filas de prueba y las borra al final, junto con su
// auditoría. Es seguro correrlo sobre una base con datos.
//
// e2e del punto 2 contra la base REAL: triggers y columna generada de
// verdad, que es lo unico que los tests mockeados no pueden cubrir.
import prisma from "../src/lib/prisma";
import {
  addWhatsappGuestToWaitingList,
  seatFromWaitingList,
} from "../src/services/waitingListService";

// Se buscan en vivo para que el script sirva en cualquier base (la local
// de cada uno, o mesas_vivas_test en el servidor), no solo en una.
let MESA1 = "";
let MESA2 = "";
let STAFF = "";

async function buscarDatos() {
  const mesas = await prisma.casinoTable.findMany({
    where: { deletedAt: null, status: "ABIERTA" },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
    take: 2,
  });
  if (mesas.length < 2) {
    throw new Error(
      "Hacen falta al menos 2 mesas ABIERTAS para correr esta verificación."
    );
  }
  const staff = await prisma.user.findFirst({ select: { id: true } });
  if (!staff) throw new Error("No hay ningún usuario para usar como actor.");

  MESA1 = mesas[0].id;
  MESA2 = mesas[1].id;
  STAFF = staff.id;
  console.log(`mesas: ${mesas[0].name} / ${mesas[1].name}`);
}

let fallos = 0;
const chk = (ok: boolean, msg: string) => {
  console.log((ok ? "OK   " : "FALLA") + " | " + msg);
  if (!ok) fallos++;
};

const claves = async (id: string) => {
  const r: any[] = await prisma.$queryRawUnsafe(
    "SELECT status, origin, document_type, document_number, last_name, seated_key, active_per_table_key FROM waiting_list_entries WHERE id = ?",
    id
  );
  return r[0];
};

const creados: string[] = [];

(async () => {
  try {
    await buscarDatos();

    // ── 1. Alta por WhatsApp ──
    const e1 = await addWhatsappGuestToWaitingList(MESA1, { firstName: "E2E-Oscar" }, STAFF);
    creados.push(e1.id);
    let f = await claves(e1.id);
    chk(f.status === "ANOTADO", "1) entra en ANOTADO (no PRESENTE): " + f.status);
    chk(f.origin === "WHATSAPP", "1) origin = " + f.origin);
    chk(f.document_number === null, "1) sin documento");
    chk(f.last_name === "", '1) apellido queda "" (columna NOT NULL)');
    chk(
      f.seated_key === null && f.active_per_table_key === null,
      "1) las 2 claves de unicidad quedan NULL (CONCAT con NULL)"
    );

    // ── 2. Sentarlo SIN documento: tiene que fallar ──
    let rechazo = null;
    try {
      await seatFromWaitingList(e1.id, STAFF);
    } catch (err: any) {
      rechazo = err.statusCode;
    }
    chk(rechazo === 400, "2) sentar sin documento se rechaza con 400 (fue " + rechazo + ")");

    // ── 3. Sentarlo CON documento ──
    const res = await seatFromWaitingList(e1.id, STAFF, {
      documentType: "DNI",
      documentNumber: "90000099",
      lastName: "E2E-Perez",
    });
    chk(res.message === "Jugador sentado correctamente.", "3) " + res.message);
    f = await claves(e1.id);
    chk(f.status === "SENTADO", "3) quedo SENTADO");
    chk(f.document_number === "90000099", "3) el documento quedo escrito");
    chk(f.last_name === "E2E-Perez", "3) el apellido se completo");
    // LO IMPORTANTE: la base volvio a calcular las claves.
    chk(f.seated_key !== null, "3) seated_key AHORA SI se calculo (la generada reacciono)");
    chk(f.active_per_table_key !== null, "3) active_per_table_key AHORA SI se calculo (el trigger reacciono)");

    // ── 4. EL BUG QUE EVITAMOS, contra la base real ──
    // Dos anotados por WhatsApp sin documento, en mesas distintas. Al
    // sentar al segundo, el primero NO tiene que ser retirado de su mesa.
    const a = await addWhatsappGuestToWaitingList(MESA1, { firstName: "E2E-SinDoc-A" }, STAFF);
    const b = await addWhatsappGuestToWaitingList(MESA2, { firstName: "E2E-SinDoc-B" }, STAFF);
    creados.push(a.id, b.id);

    await seatFromWaitingList(a.id, STAFF, { documentType: "DNI", documentNumber: "90000097" });
    await seatFromWaitingList(b.id, STAFF, { documentType: "DNI", documentNumber: "90000098" });

    const fa = await claves(a.id);
    const fb = await claves(b.id);
    chk(fa.status === "SENTADO", "4) A sigue SENTADO en su mesa (no lo retiro el de B): " + fa.status);
    chk(fb.status === "SENTADO", "4) B quedo SENTADO: " + fb.status);
    chk(fa.seated_key !== fb.seated_key, "4) claves distintas: son dos personas distintas");

    const autoRetiros = await prisma.auditLog.count({
      where: {
        action: "PLAYER_AUTO_LEFT_TABLE_ON_RESEAT",
        entityId: { in: [a.id, b.id] },
      },
    });
    chk(autoRetiros === 0, "4) 0 retiros automaticos por equivocacion (fue " + autoRetiros + ")");

    // ── 5. Auditoria del alta ──
    const aud = await prisma.auditLog.count({
      where: { action: "WHATSAPP_ENTRY_ADDED", entityId: { in: creados } },
    });
    chk(aud === 3, "5) 3 registros WHATSAPP_ENTRY_ADDED en auditoria (fue " + aud + ")");
  } catch (err: any) {
    console.log("ERROR INESPERADO:", err.message);
    fallos++;
  } finally {
    // Limpieza: se borran las filas de prueba y su auditoria.
    if (creados.length) {
      await prisma.auditLog.deleteMany({ where: { entityId: { in: creados } } });
      await prisma.waitingListEntry.deleteMany({ where: { id: { in: creados } } });
      console.log("\n(limpieza: " + creados.length + " filas de prueba borradas)");
    }
    console.log(fallos === 0 ? "=== TODO OK ===" : "=== " + fallos + " FALLA(S) ===");
    await prisma.$disconnect();
  }
})();
