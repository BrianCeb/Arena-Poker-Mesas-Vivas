import { Router } from "express";
import {
  joinWaitingList,
  leaveWaitingList,
  getMyEntries,
  getTableEntries,
  seatFromWaitingList,
  removeEntry,
  seatWalkin,
  seatWalkinGuest,
  markPresent,
  addToWaitingList,
  addWalkinGuestToWaitingList,
  addWhatsappGuestToWaitingList,
} from "../services/waitingListService";
import { requireAuth, requireRole } from "../middleware/auth";
import { AppError } from "../lib/errors";

const router = Router();

// ── Jugador (cualquier usuario autenticado) ──

router.post("/tables/:tableId/join", requireAuth, async (req, res) => {
  try {
    const entry = await joinWaitingList(req.params.tableId, req.user!.userId);
    res.status(201).json(entry);
  } catch (err) {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  }
});

router.post("/tables/:tableId/leave", requireAuth, async (req, res) => {
  try {
    const result = await leaveWaitingList(req.user!.userId, req.params.tableId);
    res.json(result);
  } catch (err) {
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  }
});

router.get("/me", requireAuth, async (req, res) => {
  try {
    const entries = await getMyEntries(req.user!.userId);
    res.json(entries);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  }
});

router.get(
  "/tables/:tableId/entries",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const result = await getTableEntries(req.params.tableId);
      res.json(result);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// ── Personal del casino (ADMIN/SUPERVISOR/OPERADOR) ──

router.patch(
  "/:entryId/seat",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      // documentType/documentNumber/lastName son OPCIONALES: solo hacen
      // falta cuando se sienta a alguien anotado por WhatsApp, que se
      // cargó sin documento. Si la inscripción ya lo tiene, se ignoran
      // (el service nunca sobreescribe un documento existente).
      const { documentType, documentNumber, lastName } = req.body ?? {};
      const datos =
        documentType && documentNumber
          ? { documentType, documentNumber, lastName }
          : undefined;
      const result = await seatFromWaitingList(
        req.params.entryId,
        req.user!.userId,
        datos
      );
      res.json(result);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// Marca a alguien que ya estaba ANOTADO como PRESENTE (ya está físicamente
// en el casino). Solo lo hace el staff — es informativo, no cambia el
// orden de la cola.
router.patch(
  "/:entryId/present",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const result = await markPresent(req.params.entryId, req.user!.userId);
      res.json(result);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

router.delete(
  "/:entryId",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR"),
  async (req, res) => {
    try {
      const result = await removeEntry(
        req.params.entryId,
        req.user!.userId,
        req.body?.reason,
        req.body?.cashOutAmount
      );
      res.json(result);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

router.post(
  "/tables/:tableId/seat-walkin",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const { userId } = req.body;
      const entry = await seatWalkin(req.params.tableId, userId, req.user!.userId);
      res.status(201).json(entry);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// Invitado sin cuenta en la app: el personal carga documento + nombre a
// mano en vez de buscar un usuario existente.
router.post(
  "/tables/:tableId/seat-walkin-guest",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const { documentType, documentNumber, firstName, lastName } = req.body;
      const entry = await seatWalkinGuest(
        req.params.tableId,
        { documentType, documentNumber, firstName, lastName },
        req.user!.userId
      );
      res.status(201).json(entry);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// Agrega a la lista de espera (sin sentar) a un usuario YA registrado que
// nunca se anotó desde la app. El staff elige el estado inicial: ANOTADO
// o PRESENTE.
router.post(
  "/tables/:tableId/add",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const { userId, status, origin } = req.body;
      // El origen se valida en lugar de confiar en el body: el staff solo
      // puede cargar MANUAL_STAFF (la persona está acá) o WHATSAPP (avisó
      // por mensaje). APP queda fuera a propósito — diría que la persona
      // se anotó sola desde la app, que no es lo que pasó.
      if (origin !== undefined && origin !== "MANUAL_STAFF" && origin !== "WHATSAPP") {
        return res.status(400).json({ error: "Origen inválido." });
      }
      const entry = await addToWaitingList(
        req.params.tableId,
        userId,
        status,
        req.user!.userId,
        origin
      );
      res.status(201).json(entry);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// Igual que seat-walkin-guest, pero agrega a la lista de espera (no
// sienta). Siempre entra fijo en PRESENTE — ver comentario en el service.
router.post(
  "/tables/:tableId/add-guest",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const { documentType, documentNumber, firstName, lastName } = req.body;
      const entry = await addWalkinGuestToWaitingList(
        req.params.tableId,
        { documentType, documentNumber, firstName, lastName },
        req.user!.userId
      );
      res.status(201).json(entry);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

// Anota por WhatsApp a alguien SIN cuenta, con solo el nombre. Entra
// fijo en ANOTADO (todavía no llegó al casino) y sin documento, que se
// pide recién al sentarlo. Ver el comentario largo en el service.
router.post(
  "/tables/:tableId/add-whatsapp",
  requireAuth,
  requireRole("ADMIN", "SUPERVISOR", "OPERADOR"),
  async (req, res) => {
    try {
      const { firstName, lastName } = req.body;
      const entry = await addWhatsappGuestToWaitingList(
        req.params.tableId,
        { firstName, lastName },
        req.user!.userId
      );
      res.status(201).json(entry);
    } catch (err) {
      if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: "Error interno del servidor." });
    }
  }
);

export default router;
