-- Agrega el estado EXPIRADO a `waiting_list_entries.status`, para el
-- cierre de jornada de las 06:00 (punto 1 de PLAN-CAMBIOS-DIC-2026.md).
--
-- ⚠️ PARA SISTEMAS (Horacio): aplicar PRIMERO en `mesas_vivas_test` y
-- recién después en producción. Esta migración hace un MODIFY COLUMN
-- sobre una columna de la que depende una columna GENERATED STORED
-- (`seated_key`) y de la que dependen 2 triggers, así que conviene
-- verla pasar en test antes de tocar la base real. Al final de este
-- archivo están las consultas de verificación post-aplicación.
--
-- Se aplica con `npx prisma migrate deploy` (nunca `prisma db push`:
-- borraría las columnas generadas y los triggers manuales).

-- ── Por qué EXPIRADO va AL FINAL del ENUM ──
-- MySQL/MariaDB almacenan las columnas ENUM por POSICIÓN ORDINAL, no por
-- texto: internamente 'ANOTADO' es 1, 'PRESENTE' es 2, etc. Si se
-- insertara EXPIRADO en el medio de la lista, todas las filas existentes
-- quedarían remapeadas en silencio a otro estado (lo que hoy es
-- 'RETIRADO' pasaría a leerse como 'CANCELADO_ADMIN'). Agregarlo al
-- final deja los ordinales 1..5 intactos y le asigna el 6 al valor
-- nuevo, así que ninguna fila existente cambia de estado.
--
-- Los 5 valores previos se repiten ABAJO EN EL MISMO ORDEN que tenían.
-- Verificado antes de escribir esta migración con:
--   SELECT COLUMN_TYPE FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'waiting_list_entries'
--      AND COLUMN_NAME = 'status';
--   -> enum('ANOTADO','PRESENTE','SENTADO','RETIRADO','CANCELADO_ADMIN')

ALTER TABLE `waiting_list_entries`
  MODIFY COLUMN `status`
    ENUM('ANOTADO', 'PRESENTE', 'SENTADO', 'RETIRADO', 'CANCELADO_ADMIN', 'EXPIRADO')
    NOT NULL DEFAULT 'ANOTADO';

-- ── Por qué acá NO se tocan los triggers ──
-- La migración `add_marketing_consent_and_presente_status` sí tuvo que
-- recrear los 2 triggers de `active_per_table_key` al agregar PRESENTE.
-- Esta NO, y el motivo es importante: las expresiones de unicidad
-- parcial son listas EXPLÍCITAS DE INCLUSIÓN de los estados activos, no
-- exclusiones:
--
--   active_per_table_key (triggers BEFORE INSERT / BEFORE UPDATE):
--     CASE WHEN NEW.status IN ('ANOTADO','PRESENTE','SENTADO')
--          THEN SHA2(...) ELSE NULL END
--
--   seated_key (columna GENERATED ALWAYS AS ... STORED):
--     CASE WHEN status = 'SENTADO' THEN SHA2(...) ELSE NULL END
--
-- PRESENTE era un estado ACTIVO, así que había que sumarlo a la lista o
-- quedaba fuera de la protección de unicidad. EXPIRADO es lo contrario:
-- es un estado INACTIVO (la inscripción venció), así que tiene que
-- quedar afuera — y queda afuera solo, sin tocar nada, porque cae en el
-- ELSE NULL. MariaDB trata cada NULL como un valor distinto, así que las
-- filas vencidas no compiten por unicidad y una inscripción EXPIRADA no
-- bloquea anotarse de nuevo al día siguiente. Que es justo lo que
-- necesita el cierre de jornada.
--
-- Comprobado empíricamente contra la base local antes de escribir esto:
-- una fila RETIRADO (el otro estado inactivo) queda con
-- active_per_table_key = NULL y seated_key = NULL. EXPIRADO se va a
-- comportar igual.
--
-- ⚠️ SI EN EL FUTURO SE AGREGA OTRO ESTADO: preguntarse si es ACTIVO o
-- INACTIVO. Si es activo, hay que recrear los 2 triggers sumándolo a la
-- lista (y revisar si corresponde también en seated_key). Si es
-- inactivo, no hay nada que hacer.

-- ── Verificación post-aplicación (correr a mano, no son parte del DDL) ──
-- 1. El enum tiene los 6 valores, con EXPIRADO último:
--      SHOW COLUMNS FROM `waiting_list_entries` LIKE 'status';
-- 2. Ninguna fila cambió de estado (comparar contra lo de antes):
--      SELECT status, COUNT(*) FROM `waiting_list_entries` GROUP BY status;
-- 3. `seated_key` sigue siendo STORED GENERATED y los 2 índices únicos
--    siguen en pie (el MODIFY COLUMN toca una columna de la que depende):
--      SHOW CREATE TABLE `waiting_list_entries`;
-- 4. Los 2 triggers sobrevivieron al MODIFY COLUMN:
--      SHOW TRIGGERS LIKE 'waiting_list_entries';
--    Tienen que seguir apareciendo los dos, con los 3 estados activos:
--      waiting_list_entries_active_per_table_key_ins  (BEFORE INSERT)
--      waiting_list_entries_active_per_table_key_upd  (BEFORE UPDATE)
