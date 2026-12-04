import { WaitingListOrigin } from "@prisma/client";
import prisma from "../lib/prisma";
import { AppError } from "../lib/errors";
import { broadcastTablesChanged } from "../lib/realtime";
import {
  activeStatusFilter,
  isActiveStatus,
  isWaitingStatus,
  WaitingEntryStatus,
} from "../lib/waitingListStatus";

// Configurable por entorno para que el casino pueda ajustar la ventana sin
// tocar código ni redeployar. RECENT_CASHOUT_WINDOW_MINUTES en el .env;
// si no está definida, se usa el default de 2 horas (120 minutos).
const RECENT_CASHOUT_WINDOW_MS =
  Number(process.env.RECENT_CASHOUT_WINDOW_MINUTES || 120) * 60 * 1000;

function formatMinutesAgo(date: Date): string {
  const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
  if (minutes < 1) return "menos de un minuto";
  if (minutes === 1) return "1 minuto";
  return `${minutes} minutos`;
}

// Advertencia (no bloqueante) para el personal: esta persona cobró fichas
// hace menos de 2 horas, en cualquier mesa. No impide sentarla — es una
// decisión que queda en manos del supervisor.
async function checkRecentCashOutWarning(
  documentType: string | null,
  documentNumber: string | null
): Promise<string | null> {
  // Sin documento no se puede identificar a la persona, asi que no hay
  // advertencia posible. La guarda NO es decorativa: Prisma traduce
  // `documentNumber: null` a `IS NULL`, que matchearia la fila de
  // CUALQUIER otro invitado sin documento y mostraria el cash-out de
  // otra persona. Pasa con los anotados por WhatsApp, que se cargan con
  // solo el nombre.
  if (!documentType || !documentNumber) return null;

  const recent = await prisma.waitingListEntry.findFirst({
    where: {
      documentType: documentType as any,
      documentNumber,
      status: "CANCELADO_ADMIN",
      cashOutAt: { gte: new Date(Date.now() - RECENT_CASHOUT_WINDOW_MS) },
    },
    orderBy: { cashOutAt: "desc" },
    include: { table: true },
  });

  if (!recent || !recent.cashOutAt) return null;

  const amountText = recent.cashOutAmount != null ? `$${recent.cashOutAmount} ` : "";
  return `Atención: este jugador cobró ${amountText}hace ${formatMinutesAgo(recent.cashOutAt)} en ${recent.table.name}.`;
}

// ── JUGADOR ───────────────────────────────────────────────────

export async function joinWaitingList(tableId: string, userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.status !== "ACTIVA") {
    throw new AppError(403, "Tu cuenta no está habilitada para anotarte.");
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }
  if (table.status !== "ABIERTA") {
    throw new AppError(409, "Esta mesa no está abierta en este momento.");
  }

  // Un jugador puede estar anotado en varias mesas a la vez (por ejemplo,
  // jugando en una mientras espera lugar en otra más fuerte). Lo único
  // que no puede pasar es tener dos inscripciones activas en la MISMA
  // mesa. El chequeo acá es solo para dar un mensaje claro: la garantía
  // real la da el índice único parcial de la base — ver el catch de
  // P2002 más abajo, que cubre el caso de que dos requests casi
  // simultáneas pasen este chequeo a la vez (doble click, dos pestañas).
  // Incluye PRESENTE: alguien ya marcado presente también cuenta como
  // inscripción activa acá.
  const existingActiveHere = await prisma.waitingListEntry.findFirst({
    where: { userId, tableId, status: { in: activeStatusFilter() } },
  });
  if (existingActiveHere) {
    throw new AppError(409, "Ya estás anotado en esta mesa.");
  }

  try {
    const entry = await prisma.waitingListEntry.create({
      data: {
        userId,
        tableId,
        status: "ANOTADO",
        origin: "APP",
        documentType: user.documentType,
        documentNumber: user.documentNumber,
        firstName: user.firstName,
        lastName: user.lastName,
      },
    });
    broadcastTablesChanged();
    return entry;
  } catch (err: any) {
    if (err.code === "P2002") {
      throw new AppError(409, "Ya estás anotado en esta mesa.");
    }
    throw err;
  }
}

export async function leaveWaitingList(userId: string, tableId: string) {
  // Incluye PRESENTE: retirarse vos mismo sigue permitido mientras no
  // estés SENTADO (ver el chequeo de abajo), sin importar si ya te
  // habían marcado presente o no.
  const entry = await prisma.waitingListEntry.findFirst({
    where: { userId, tableId, status: { in: activeStatusFilter() } },
  });
  if (!entry) {
    throw new AppError(404, "No tenés ninguna inscripción activa en esa mesa.");
  }
  if (entry.status === "SENTADO") {
    // Un jugador sentado no puede auto-retirarse: eso significaría dejar
    // la mesa, una decisión que tiene que gestionar el personal desde
    // el panel (ver removeEntry).
    throw new AppError(
      403,
      "No podés retirarte vos mismo de una mesa en la que ya estás sentado. Pedile a un supervisor que te retire desde el panel."
    );
  }

  await prisma.waitingListEntry.update({
    where: { id: entry.id },
    data: { status: "RETIRADO", leftAt: new Date() },
  });

  broadcastTablesChanged();
  return { message: "Te retiraste de la lista." };
}

export async function getMyEntries(userId: string) {
  const entries = await prisma.waitingListEntry.findMany({
    where: { userId, status: { in: activeStatusFilter() } },
    include: { table: true },
    orderBy: { createdAt: "asc" },
  });
  return entries; // [] si no tiene ninguna — el frontend lo maneja
}

export async function getTableEntries(tableId: string) {
  const entries = await prisma.waitingListEntry.findMany({
    where: { tableId, status: { in: activeStatusFilter() } },
    include: {
      user: { select: { id: true, firstName: true, lastName: true, documentNumber: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  return {
    seated: entries.filter((e) => e.status === "SENTADO"),
    // ANOTADO y PRESENTE quedan juntos acá (todavía no están sentados);
    // cada entrada trae su propio `status` para que el panel admin
    // distinga cuál está físicamente en el lugar.
    waiting: entries.filter((e) => isWaitingStatus(e.status)),
  };
}

// ── PERSONAL DEL CASINO ──────────────────────────────────────

// Marca como "presente" a alguien que ya se había anotado desde la app
// (estaba en ANOTADO). Solo lo hace el staff desde el panel — el jugador
// no puede auto-marcarse presente. Es puramente informativo: no cambia
// el orden de la cola, `seatFromWaitingList` sigue respetando el orden
// de anotación de siempre.
export async function markPresent(entryId: string, actorId: string) {
  const entry = await prisma.waitingListEntry.findUnique({ where: { id: entryId } });
  if (!entry || entry.status !== "ANOTADO") {
    throw new AppError(404, "Inscripción no encontrada o no está en estado 'anotado'.");
  }

  await prisma.$transaction([
    prisma.waitingListEntry.update({
      where: { id: entryId },
      data: { status: "PRESENTE" },
    }),
    prisma.auditLog.create({
      data: {
        actorId,
        action: "ENTRY_MARKED_PRESENT",
        entityType: "WaitingListEntry",
        entityId: entryId,
        previousState: { status: "ANOTADO" },
        newState: { status: "PRESENTE" },
      },
    }),
  ]);

  broadcastTablesChanged();
  return { message: "Jugador marcado como presente." };
}

// Datos que el personal carga AL SENTAR a alguien que se anotó sin
// documento (los anotados por WhatsApp). Si la inscripción ya tiene
// documento, no hace falta mandar nada.
export type DatosAlSentar = {
  documentType: string;
  documentNumber: string;
  lastName?: string;
};

export async function seatFromWaitingList(
  entryId: string,
  actorId: string,
  datos?: DatosAlSentar
) {
  const entry = await prisma.waitingListEntry.findUnique({
    where: { id: entryId },
    include: { table: true },
  });
  // Se puede sentar tanto a alguien ANOTADO como a alguien ya marcado
  // PRESENTE — PRESENTE es solo informativo, no es un paso obligatorio.
  if (!entry || !isWaitingStatus(entry.status)) {
    throw new AppError(404, "Inscripción no encontrada o ya no está en espera.");
  }

  // Un anotado por WhatsApp se carga con SOLO EL NOMBRE, sin documento.
  // Para SENTARLO el documento es obligatorio, y no es un capricho: las
  // 2 expresiones de unicidad parcial de MariaDB se calculan con
  // SHA2(CONCAT(document_type, ':', document_number, ...)), y CONCAT con
  // un NULL devuelve NULL. Sin documento las 2 claves quedan nulas y la
  // base deja de impedir que la misma persona esté SENTADA en dos mesas
  // a la vez (comprobado). Además la alerta de cash-out no puede
  // identificarla. Pidiéndolo acá, las 2 restricciones vuelven a aplicar
  // justo en el único momento en que hay riesgo real.
  const faltabaDocumento = !entry.documentType || !entry.documentNumber;
  const documentType = entry.documentType ?? datos?.documentType ?? null;
  const documentNumber = entry.documentNumber ?? datos?.documentNumber ?? null;
  if (!documentType || !documentNumber) {
    throw new AppError(
      400,
      "Para sentar a esta persona hay que cargar su documento."
    );
  }

  const seatedCount = await prisma.waitingListEntry.count({
    where: { tableId: entry.tableId, status: "SENTADO" },
  });
  if (seatedCount >= entry.table.capacity) {
    throw new AppError(409, "La mesa no tiene lugar disponible.");
  }

  // Una persona no puede estar SENTADO en dos mesas a la vez. Si ya
  // figura sentada en otra, asumimos que se paró de ahí para venir a
  // esta y la movemos: se retira su entrada vieja y se crea/activa la
  // nueva, todo en la misma transacción.
  // Se consulta con el documento YA RESUELTO, que el chequeo de arriba
  // garantiza no nulo. Con `entry.documentType` crudo esto sería un bug:
  // Prisma traduce null a `IS NULL` y matchearía a CUALQUIER otro
  // invitado sin documento, retirándolo de su mesa por equivocación.
  const otherSeatedElsewhere = await prisma.waitingListEntry.findFirst({
    where: {
      documentType: documentType as any,
      documentNumber,
      status: "SENTADO",
      id: { not: entryId },
    },
    include: { table: true },
  });

  const operations = [];

  if (otherSeatedElsewhere) {
    operations.push(
      prisma.waitingListEntry.update({
        where: { id: otherSeatedElsewhere.id },
        data: { status: "RETIRADO", leftAt: new Date() },
      }),
      prisma.auditLog.create({
        data: {
          actorId,
          action: "PLAYER_AUTO_LEFT_TABLE_ON_RESEAT",
          entityType: "WaitingListEntry",
          entityId: otherSeatedElsewhere.id,
          previousState: { status: "SENTADO", tableId: otherSeatedElsewhere.tableId, tableName: otherSeatedElsewhere.table.name },
          newState: { status: "RETIRADO", reason: `Sentado en ${entry.table.name}` },
        },
      })
    );
  }

  operations.push(
    prisma.waitingListEntry.update({
      where: { id: entryId },
      data: {
        status: "SENTADO",
        seatedAt: new Date(),
        // Si se había anotado por WhatsApp sin documento, queda cargado
        // ahora. Al escribirse, los triggers y la columna generada
        // recalculan las 2 claves de unicidad para esta fila.
        ...(faltabaDocumento
          ? {
              documentType: documentType as any,
              documentNumber,
              ...(datos?.lastName ? { lastName: datos.lastName } : {}),
            }
          : {}),
      },
    }),
    prisma.auditLog.create({
      data: {
        actorId,
        action: "PLAYER_SEATED_FROM_WAITING_LIST",
        entityType: "WaitingListEntry",
        entityId: entryId,
        newState: {
          tableId: entry.tableId,
          tableName: entry.table.name,
          // Queda rastro de que el documento se completó al sentarlo, no
          // al anotarlo: es el caso de los anotados por WhatsApp.
          ...(faltabaDocumento ? { documentoCargadoAlSentar: true } : {}),
        },
      },
    })
  );

  await prisma.$transaction(operations);

  const warning = await checkRecentCashOutWarning(documentType, documentNumber);

  broadcastTablesChanged();
  return {
    message: otherSeatedElsewhere
      ? `Jugador sentado correctamente (se lo retiró automáticamente de ${otherSeatedElsewhere.table.name}).`
      : "Jugador sentado correctamente.",
    ...(warning ? { warning } : {}),
  };
}

export async function removeEntry(
  entryId: string,
  actorId: string,
  reason?: string,
  cashOutAmount?: number | null
) {
  const entry = await prisma.waitingListEntry.findUnique({ where: { id: entryId } });
  if (!entry || !isActiveStatus(entry.status)) {
    throw new AppError(404, "Inscripción no encontrada o ya no está activa.");
  }

  // El cash-out solo tiene sentido para alguien que estaba jugando
  // (SENTADO). Para una entrada ANOTADO/PRESENTE (todavía en espera) se
  // ignora aunque venga en la request, para no guardar un monto sin
  // sentido.
  const isSeated = entry.status === "SENTADO";

  await prisma.$transaction([
    prisma.waitingListEntry.update({
      where: { id: entryId },
      data: {
        status: "CANCELADO_ADMIN",
        leftAt: new Date(),
        cancelledBy: actorId,
        cancelReason: reason || null,
        ...(isSeated
          ? {
              cashOutAmount: cashOutAmount ?? null,
              cashOutAt: new Date(),
            }
          : {}),
      },
    }),
    prisma.auditLog.create({
      data: {
        actorId,
        action: entry.status === "SENTADO" ? "PLAYER_REMOVED_FROM_TABLE" : "ENTRY_REMOVED_FROM_WAITING_LIST",
        entityType: "WaitingListEntry",
        entityId: entryId,
        previousState: { status: entry.status },
        newState: {
          status: "CANCELADO_ADMIN",
          reason: reason || null,
          ...(isSeated ? { cashOutAmount: cashOutAmount ?? null } : {}),
        },
      },
    }),
  ]);

  broadcastTablesChanged();
  return { message: "Inscripción removida." };
}

export async function seatWalkin(tableId: string, targetUserId: string, actorId: string) {
  const targetUser = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!targetUser || targetUser.status !== "ACTIVA") {
    throw new AppError(400, "El jugador no existe o su cuenta no está habilitada.");
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }

  const existingActiveHere = await prisma.waitingListEntry.findFirst({
    where: { userId: targetUserId, tableId, status: { in: activeStatusFilter() } },
  });
  if (existingActiveHere) {
    throw new AppError(409, "Ese jugador ya tiene una inscripción activa en esta mesa.");
  }

  const seatedCount = await prisma.waitingListEntry.count({
    where: { tableId, status: "SENTADO" },
  });
  if (seatedCount >= table.capacity) {
    throw new AppError(409, "La mesa no tiene lugar disponible.");
  }

  // Mismo criterio que en seatFromWaitingList: si ya está sentado en
  // otra mesa, lo movemos automáticamente.
  const otherSeatedElsewhere = await prisma.waitingListEntry.findFirst({
    where: {
      documentType: targetUser.documentType,
      documentNumber: targetUser.documentNumber,
      status: "SENTADO",
    },
    include: { table: true },
  });

  try {
    const result = await prisma.$transaction(async (tx) => {
      if (otherSeatedElsewhere) {
        await tx.waitingListEntry.update({
          where: { id: otherSeatedElsewhere.id },
          data: { status: "RETIRADO", leftAt: new Date() },
        });
        await tx.auditLog.create({
          data: {
            actorId,
            action: "PLAYER_AUTO_LEFT_TABLE_ON_RESEAT",
            entityType: "WaitingListEntry",
            entityId: otherSeatedElsewhere.id,
            previousState: { status: "SENTADO", tableId: otherSeatedElsewhere.tableId, tableName: otherSeatedElsewhere.table.name },
            newState: { status: "RETIRADO", reason: `Sentado en ${table.name}` },
          },
        });
      }

      const entry = await tx.waitingListEntry.create({
        data: {
          userId: targetUserId,
          tableId,
          status: "SENTADO",
          origin: "MANUAL_STAFF",
          seatedAt: new Date(),
          documentType: targetUser.documentType,
          documentNumber: targetUser.documentNumber,
          firstName: targetUser.firstName,
          lastName: targetUser.lastName,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: "PLAYER_SEATED_WALKIN",
          entityType: "WaitingListEntry",
          entityId: entry.id,
          newState: { userId: targetUserId, tableId, tableName: table.name },
        },
      });

      return entry;
    });

    const warning = await checkRecentCashOutWarning(targetUser.documentType, targetUser.documentNumber);

    broadcastTablesChanged();
    return { ...result, ...(warning ? { warning } : {}) };
  } catch (err: any) {
    if (err.code === "P2002") {
      throw new AppError(409, "Ese jugador ya tiene una inscripción activa en esta mesa.");
    }
    throw err;
  }
}

// Sentar a alguien que llegó al casino SIN cuenta en la app. A diferencia
// de seatWalkin (que sienta a un usuario ya registrado), acá el personal
// carga los datos mínimos a mano y la entrada queda con userId null —
// identificada solo por su documento, igual que cualquier otra entrada.
export async function seatWalkinGuest(
  tableId: string,
  guest: { documentType: string; documentNumber: string; firstName: string; lastName: string },
  actorId: string
) {
  const documentType = guest.documentType as any;
  const documentNumber = (guest.documentNumber || "").trim();
  const firstName = (guest.firstName || "").trim();
  const lastName = (guest.lastName || "").trim();

  if (!documentType || !documentNumber || !firstName || !lastName) {
    throw new AppError(400, "Documento, nombre y apellido son obligatorios.");
  }

  // Si esta persona ya tiene una cuenta registrada, no creamos una
  // entrada "fantasma" sin userId — le avisamos al personal para que la
  // busque por nombre/DNI en el buscador normal y quede bien vinculada.
  const existingUser = await prisma.user.findUnique({
    where: { documentType_documentNumber: { documentType, documentNumber } },
  });
  if (existingUser) {
    throw new AppError(
      409,
      "Esta persona ya tiene una cuenta registrada. Buscala por nombre o DNI en vez de cargarla como invitado."
    );
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }

  const seatedCount = await prisma.waitingListEntry.count({
    where: { tableId, status: "SENTADO" },
  });
  if (seatedCount >= table.capacity) {
    throw new AppError(409, "La mesa no tiene lugar disponible.");
  }

  // Mismo criterio que en seatWalkin: si esta persona (por documento) ya
  // figura sentada en otra mesa, la movemos automáticamente.
  const otherSeatedElsewhere = await prisma.waitingListEntry.findFirst({
    where: { documentType, documentNumber, status: "SENTADO" },
    include: { table: true },
  });

  try {
    const result = await prisma.$transaction(async (tx) => {
      if (otherSeatedElsewhere) {
        await tx.waitingListEntry.update({
          where: { id: otherSeatedElsewhere.id },
          data: { status: "RETIRADO", leftAt: new Date() },
        });
        await tx.auditLog.create({
          data: {
            actorId,
            action: "PLAYER_AUTO_LEFT_TABLE_ON_RESEAT",
            entityType: "WaitingListEntry",
            entityId: otherSeatedElsewhere.id,
            previousState: { status: "SENTADO", tableId: otherSeatedElsewhere.tableId, tableName: otherSeatedElsewhere.table.name },
            newState: { status: "RETIRADO", reason: `Sentado en ${table.name}` },
          },
        });
      }

      const entry = await tx.waitingListEntry.create({
        data: {
          userId: null,
          tableId,
          status: "SENTADO",
          origin: "MANUAL_STAFF",
          seatedAt: new Date(),
          documentType,
          documentNumber,
          firstName,
          lastName,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: "GUEST_SEATED_WALKIN",
          entityType: "WaitingListEntry",
          entityId: entry.id,
          newState: { documentType, documentNumber, firstName, lastName, tableId, tableName: table.name },
        },
      });

      return entry;
    });

    const warning = await checkRecentCashOutWarning(documentType, documentNumber);

    broadcastTablesChanged();
    return { ...result, ...(warning ? { warning } : {}) };
  } catch (err: any) {
    if (err.code === "P2002") {
      throw new AppError(409, "Esa persona ya tiene una inscripción activa en esta mesa.");
    }
    throw err;
  }
}

// El staff carga a la lista de espera a alguien que YA tiene cuenta pero
// nunca se anotó desde la app — a diferencia de seatWalkin, esto NO lo
// sienta directo, lo agrega a la cola. El staff elige el estado inicial:
// ANOTADO (lo anota "en nombre de" alguien que todavía no llegó) o
// PRESENTE (ya está ahí, esperando).
export async function addToWaitingList(
  tableId: string,
  targetUserId: string,
  initialStatus: WaitingEntryStatus,
  actorId: string,
  // De dónde viene la inscripción. Por defecto MANUAL_STAFF (el staff la
  // cargó con la persona delante); WHATSAPP cuando avisó por mensaje y
  // todavía no llegó al casino.
  origin: WaitingListOrigin = "MANUAL_STAFF"
) {
  if (!isWaitingStatus(initialStatus)) {
    throw new AppError(400, "Estado inicial inválido.");
  }

  const targetUser = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!targetUser || targetUser.status !== "ACTIVA") {
    throw new AppError(400, "El jugador no existe o su cuenta no está habilitada.");
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }
  if (table.status !== "ABIERTA") {
    throw new AppError(409, "Esta mesa no está abierta en este momento.");
  }

  const existingActiveHere = await prisma.waitingListEntry.findFirst({
    where: { userId: targetUserId, tableId, status: { in: activeStatusFilter() } },
  });
  if (existingActiveHere) {
    throw new AppError(409, "Ese jugador ya tiene una inscripción activa en esta mesa.");
  }

  try {
    const entry = await prisma.$transaction(async (tx) => {
      const created = await tx.waitingListEntry.create({
        data: {
          userId: targetUserId,
          tableId,
          status: initialStatus,
          origin,
          documentType: targetUser.documentType,
          documentNumber: targetUser.documentNumber,
          firstName: targetUser.firstName,
          lastName: targetUser.lastName,
        },
      });
      await tx.auditLog.create({
        data: {
          actorId,
          action: "ENTRY_ADDED_MANUALLY",
          entityType: "WaitingListEntry",
          entityId: created.id,
          newState: { userId: targetUserId, tableId, tableName: table.name, status: initialStatus, origin },
        },
      });
      return created;
    });

    broadcastTablesChanged();
    return entry;
  } catch (err: any) {
    if (err.code === "P2002") {
      throw new AppError(409, "Ese jugador ya tiene una inscripción activa en esta mesa.");
    }
    throw err;
  }
}

// Igual que seatWalkinGuest, pero para alguien SIN cuenta que se agrega a
// la lista de espera (no se sienta directo). Siempre entra en PRESENTE,
// fijo, sin opción de elegir — decisión tomada: si el staff lo está
// cargando a mano es porque la persona está ahí físicamente en ese
// momento, no tendría sentido cargarla como ANOTADO.
export async function addWalkinGuestToWaitingList(
  tableId: string,
  guest: { documentType: string; documentNumber: string; firstName: string; lastName: string },
  actorId: string
) {
  const documentType = guest.documentType as any;
  const documentNumber = (guest.documentNumber || "").trim();
  const firstName = (guest.firstName || "").trim();
  const lastName = (guest.lastName || "").trim();

  if (!documentType || !documentNumber || !firstName || !lastName) {
    throw new AppError(400, "Documento, nombre y apellido son obligatorios.");
  }

  const existingUser = await prisma.user.findUnique({
    where: { documentType_documentNumber: { documentType, documentNumber } },
  });
  if (existingUser) {
    throw new AppError(
      409,
      "Esta persona ya tiene una cuenta registrada. Buscala por nombre o DNI en vez de cargarla como invitado."
    );
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }
  if (table.status !== "ABIERTA") {
    throw new AppError(409, "Esta mesa no está abierta en este momento.");
  }

  try {
    const entry = await prisma.$transaction(async (tx) => {
      const created = await tx.waitingListEntry.create({
        data: {
          userId: null,
          tableId,
          status: "PRESENTE",
          origin: "MANUAL_STAFF",
          documentType,
          documentNumber,
          firstName,
          lastName,
        },
      });
      await tx.auditLog.create({
        data: {
          actorId,
          action: "GUEST_ADDED_TO_WAITING_LIST",
          entityType: "WaitingListEntry",
          entityId: created.id,
          newState: { documentType, documentNumber, firstName, lastName, tableId, tableName: table.name },
        },
      });
      return created;
    });

    broadcastTablesChanged();
    return entry;
  } catch (err: any) {
    if (err.code === "P2002") {
      throw new AppError(409, "Esa persona ya tiene una inscripción activa en esta mesa.");
    }
    throw err;
  }
}

// Anotado por WhatsApp SIN cuenta. Es el caso que motivó el punto 2 del
// plan: gente grande que avisa por mensaje y a la que no se le va a pedir
// el DNI por chat. Se carga con SOLO EL NOMBRE.
//
// Espejo de addWalkinGuestToWaitingList, con tres diferencias que vienen
// de que la persona TODAVÍA NO ESTÁ en el casino:
//
//   1. Entra en ANOTADO, no en PRESENTE. PRESENTE significa "está acá",
//      y lo marca el personal cuando la ve llegar.
//   2. No se pide documento. Se pide recién al SENTARLA, en
//      seatFromWaitingList: ahí es obligatorio, porque sin documento la
//      base no puede impedir que esté sentada en dos mesas a la vez.
//   3. No se valida contra cuentas existentes por documento, porque no
//      hay documento con el que buscar. Si resulta que la persona tenía
//      cuenta, se va a ver al sentarla.
//
// Consecuencia aceptada (decisión del 4/12): mientras esté sin documento,
// la base NO impide dos inscripciones de la misma persona en la misma
// mesa, porque las claves de unicidad parcial quedan en NULL. Evitar
// duplicados queda a criterio del personal, que para eso tiene el nombre
// a la vista.
export async function addWhatsappGuestToWaitingList(
  tableId: string,
  guest: { firstName: string; lastName?: string },
  actorId: string
) {
  const firstName = (guest.firstName || "").trim();
  // El apellido es opcional: si lo dijo por mensaje, se guarda; si no,
  // queda "" y se completa al sentarlo. La columna sigue siendo NOT NULL
  // para no tener que chequear null en todo el front.
  const lastName = (guest.lastName || "").trim();

  if (!firstName) {
    throw new AppError(400, "El nombre es obligatorio.");
  }

  const table = await prisma.casinoTable.findUnique({ where: { id: tableId } });
  if (!table || table.deletedAt) {
    throw new AppError(404, "Mesa no encontrada.");
  }
  if (table.status !== "ABIERTA") {
    throw new AppError(409, "Esta mesa no está abierta en este momento.");
  }

  const entry = await prisma.$transaction(
    async (tx) => {
      const created = await tx.waitingListEntry.create({
        data: {
          userId: null,
          tableId,
          status: "ANOTADO",
          origin: "WHATSAPP",
          // Sin documento a propósito: se carga al sentarlo.
          documentType: null,
          documentNumber: null,
          firstName,
          lastName,
        },
      });
      await tx.auditLog.create({
        data: {
          actorId,
          action: "WHATSAPP_ENTRY_ADDED",
          entityType: "WaitingListEntry",
          entityId: created.id,
          newState: {
            firstName,
            lastName,
            tableId,
            tableName: table.name,
            status: "ANOTADO",
            origin: "WHATSAPP",
            sinDocumento: true,
          },
        },
      });
      return created;
    },
    {
      // El default de Prisma (5 s) NO alcanza en un arranque en frío: se
      // midió un primer query de 8,7 s y la transacción moría con
      // "Transaction already closed" (P2028). Lo encontró el test e2e
      // contra la base real; los tests mockeados no pueden verlo. Mismo
      // motivo y mismos valores que endOfDayService.
      maxWait: 10_000,
      timeout: 30_000,
    }
  );

  broadcastTablesChanged();
  return entry;
}
