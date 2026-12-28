import { z } from 'zod';
import type { DB } from '../../db/connection.js';
import { deleteFlagEvents, flagEvents } from '../../lib/flags.js';
import { endOfColumn, fillMissingPositions, moveSchema, positionBefore } from '../../lib/board.js';
import { badRequest, notFound } from '../../lib/http.js';
import { addDays, nowIso, startOfLocalDayUtc, todayLocal } from '../../lib/time.js';
import {
  PRIORITIES,
  optionalDate,
  optionalId,
  optionalInstant,
  optionalNumber,
  optionalText,
  requiredId,
  requiredText,
  sentOnly,
} from '../../lib/validation.js';
import { removeTaskUploads } from '../comments.js';
import { logAction, logCreated, tracked } from '../activity.js';
import { parseTags, setTaskTags, TASK_TAGS_JSON, tagListSchema } from '../tags.js';
import { getStatus, type StatusRow } from '../statuses.js';
import { applyStatusEntry, deadlineState } from './rules.js';

export const createTaskSchema = z.object({
  title: requiredText(200),
  description: optionalText,
  notes: optionalText,
  sector_id: requiredId,
  requester_id: optionalId, // vazio → herda o solicitante do outcome (obrigatório se não houver de quem herdar)
  assignee_id: requiredId,
  status_id: optionalId, // vazio → status padrão configurado
  epic_id: optionalId,
  outcome_id: optionalId,
  priority: z.preprocess((v) => (v === '' || v == null ? undefined : v), z.enum(PRIORITIES).default('media')),
  estimated_hours: optionalNumber.refine((v) => v === null || v >= 0, 'não pode ser negativo'),
  planned_start_date: optionalDate,
  planned_end_date: optionalDate, // opcional: sem prazo, a tarefa nunca fica "atrasada"
  /** Nomes das tags (tags novas são criadas). */
  tags: tagListSchema.optional(),
});

export const updateTaskSchema = createTaskSchema
  .extend({
    status_id: requiredId,
    planned_end_date: optionalDate,
    // Ajustes manuais (correções) das datas reais. Só são aplicados se diferirem do valor gravado.
    started_at: optionalInstant,
    completed_at: optionalInstant,
  })
  .partial();

export type TaskFilters = {
  status_id?: number;
  assignee_id?: number;
  requester_id?: number;
  sector_id?: number;
  epic_id?: number;
  outcome_id?: number;
  priority?: string;
  from?: string;
  to?: string;
  period_field?: 'planned_end' | 'created' | 'completed';
  overdue?: boolean;
  /** Somente tarefas com flag. */
  flagged?: boolean;
  /** Somente tarefas com esta tag. */
  tag_id?: number;
  /** Horizonte herdado: o do outcome da tarefa ou, sem outcome, o do épico. */
  horizon?: string;
  q?: string;
};

const BASE_SELECT = `
  SELECT t.*,
         s.name  AS status_name, s.color AS status_color, s.position AS status_position,
         s.is_completion_status AS is_completed, s.is_cancel_status AS is_canceled, s.is_start_status AS status_is_start,
         sec.name AS sector_name,
         req.name AS requester_name,
         asg.name AS assignee_name,
         e.name  AS epic_name,
         o.name  AS outcome_name,
         o.color AS outcome_color,
         fu.name AS flagged_by_name,
         ${TASK_TAGS_JSON} AS tags,
         (SELECT COUNT(*) FROM task_comments c WHERE c.task_id = t.id) AS comments_count
    FROM tasks t
    JOIN statuses s   ON s.id = t.status_id
    JOIN sectors sec  ON sec.id = t.sector_id
    JOIN users req    ON req.id = t.requester_id
    JOIN users asg    ON asg.id = t.assignee_id
    LEFT JOIN epics e    ON e.id = t.epic_id AND e.deleted_at IS NULL     -- épico/outcome na lixeira: some da tarefa
    LEFT JOIN outcomes o ON o.id = t.outcome_id AND o.deleted_at IS NULL
    LEFT JOIN users fu   ON fu.id = t.flagged_by`;

export type TaskRow = Record<string, unknown> & {
  id: number;
  status_id: number;
  planned_end_date: string | null;
  started_at: string | null;
  completed_at: string | null;
  is_completed: number;
  is_canceled?: number;
};

function decorate(row: TaskRow, today: string) {
  const state = deadlineState(row, !!row.is_completed, today, !!row.is_canceled);
  return {
    ...row,
    tags: parseTags(row.tags),
    is_completed: !!row.is_completed,
    is_canceled: !!row.is_canceled,
    deadline_state: state,
    is_overdue: state === 'atrasada',
  };
}

/** Monta cláusulas WHERE compartilhadas entre lista de tarefas e dashboard. */
export function buildTaskWhere(f: TaskFilters, today = todayLocal()) {
  const where = ['t.deleted_at IS NULL'];
  const params: unknown[] = [];
  const eq = (col: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') {
      where.push(`${col} = ?`);
      params.push(v);
    }
  };
  eq('t.status_id', f.status_id);
  eq('t.assignee_id', f.assignee_id);
  eq('t.requester_id', f.requester_id);
  eq('t.sector_id', f.sector_id);
  eq('t.epic_id', f.epic_id);
  eq('t.outcome_id', f.outcome_id);
  eq('t.priority', f.priority);
  if (f.q) {
    where.push('(t.title LIKE ? OR t.description LIKE ?)');
    params.push(`%${f.q}%`, `%${f.q}%`);
  }
  if (f.from || f.to) {
    const field = f.period_field ?? 'planned_end';
    if (field === 'planned_end') {
      if (f.from) (where.push('t.planned_end_date >= ?'), params.push(f.from));
      if (f.to) (where.push('t.planned_end_date <= ?'), params.push(f.to));
    } else {
      const col = field === 'created' ? 't.created_at' : 't.completed_at';
      if (f.from) (where.push(`${col} >= ?`), params.push(startOfLocalDayUtc(f.from)));
      if (f.to) (where.push(`${col} < ?`), params.push(startOfLocalDayUtc(addDays(f.to, 1))));
    }
  }
  if (f.overdue) {
    where.push(
      's.is_completion_status = 0 AND s.is_cancel_status = 0 AND t.planned_end_date IS NOT NULL AND t.planned_end_date < ?',
    );
    params.push(today);
  }
  if (f.flagged) where.push('t.flagged_at IS NOT NULL');
  if (f.horizon) {
    where.push(
      `COALESCE((SELECT horizon FROM outcomes WHERE id = t.outcome_id), (SELECT horizon FROM epics WHERE id = t.epic_id)) = ?`,
    );
    params.push(f.horizon);
  }
  if (f.tag_id) {
    where.push('EXISTS (SELECT 1 FROM task_tags tt WHERE tt.task_id = t.id AND tt.tag_id = ?)');
    params.push(f.tag_id);
  }
  return { sql: where.join(' AND '), params };
}

export function listTasks(db: DB, f: TaskFilters) {
  const today = todayLocal();
  const { sql, params } = buildTaskWhere(f, today);
  const rows = db
    .prepare(
      `${BASE_SELECT} WHERE ${sql}
       ORDER BY s.position,
                CASE t.priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END,
                t.planned_end_date IS NULL, t.planned_end_date, t.id`,
    )
    .all(...params) as TaskRow[];
  return rows.map((r) => decorate(r, today));
}

export function getTask(db: DB, id: number) {
  const row = db.prepare(`${BASE_SELECT} WHERE t.id = ? AND t.deleted_at IS NULL`).get(id) as TaskRow | undefined;
  if (!row) throw notFound('Tarefa');
  const history = db
    .prepare(
      `SELECT h.id, h.changed_at, h.from_status_id, h.to_status_id,
              fs.name AS from_status_name, ts.name AS to_status_name, ts.color AS to_status_color,
              u.name AS changed_by_name
         FROM task_status_history h
         LEFT JOIN statuses fs ON fs.id = h.from_status_id
         JOIN statuses ts ON ts.id = h.to_status_id
         LEFT JOIN users u ON u.id = h.changed_by
        WHERE h.task_id = ?
        ORDER BY h.changed_at, h.id`,
    )
    .all(id);
  return { ...decorate(row, todayLocal()), history, flag_events: flagEvents(db, 'task', id) };
}

function requireRow(db: DB, table: string, id: number | null | undefined, label: string) {
  if (id == null) return null;
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!row) throw badRequest(`${label} inválido(a).`);
  return row as Record<string, unknown>;
}

function resolveEpicFromOutcome(db: DB, epicId: number | null, outcomeId: number | null): number | null {
  if (outcomeId == null) return epicId;
  const outcome = requireRow(db, 'outcomes', outcomeId, 'Outcome') as { epic_id: number };
  // Um outcome pertence a um épico: a tarefa herda o épico do outcome.
  return outcome.epic_id;
}

/** Solicitante do outcome, que as tarefas ligadas a ele herdam quando não informam outro. */
function outcomeRequester(db: DB, outcomeId: number | null | undefined): number | null {
  if (outcomeId == null) return null;
  const o = db.prepare('SELECT requester_id FROM outcomes WHERE id = ?').get(outcomeId) as { requester_id: number | null } | undefined;
  return o?.requester_id ?? null;
}

function recordHistory(db: DB, taskId: number, from: number | null, to: number, userId: number, at: string) {
  db.prepare(
    'INSERT INTO task_status_history (task_id, from_status_id, to_status_id, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)',
  ).run(taskId, from, to, userId, at);
}

function activeStatus(db: DB, id: number): StatusRow {
  const st = getStatus(db, id);
  if (!st || !st.active) throw badRequest('Status inválido ou inativo.');
  return st;
}

export function createTask(db: DB, input: unknown, userId: number, now = nowIso()) {
  const d = createTaskSchema.parse(input);
  let statusId = d.status_id;
  if (statusId == null) {
    const def = db
      .prepare('SELECT id FROM statuses WHERE active = 1 ORDER BY is_default DESC, position LIMIT 1')
      .get() as { id: number } | undefined;
    if (!def) throw badRequest('Nenhum status ativo configurado.');
    statusId = def.id;
  }
  const status = activeStatus(db, statusId);
  requireRow(db, 'sectors', d.sector_id, 'Setor');
  requireRow(db, 'users', d.assignee_id, 'Responsável');
  requireRow(db, 'epics', d.epic_id, 'Épico');
  const epicId = resolveEpicFromOutcome(db, d.epic_id, d.outcome_id);
  const requesterId = d.requester_id ?? outcomeRequester(db, d.outcome_id);
  if (requesterId == null) throw badRequest('Solicitante é obrigatório.');
  requireRow(db, 'users', requesterId, 'Solicitante');
  const dates = applyStatusEntry({ started_at: null, completed_at: null }, status, now);

  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO tasks (title, description, notes, sector_id, requester_id, assignee_id, epic_id, outcome_id,
                            status_id, priority, estimated_hours, planned_start_date, planned_end_date,
                            board_position, started_at, completed_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.title,
        d.description,
        d.notes,
        d.sector_id,
        requesterId,
        d.assignee_id,
        epicId,
        d.outcome_id,
        status.id,
        d.priority,
        d.estimated_hours,
        d.planned_start_date,
        d.planned_end_date,
        endOfColumn(db, 'tasks', status.id),
        dates.started_at,
        dates.completed_at,
        userId,
        now,
        now,
      );
    const newId = Number(info.lastInsertRowid);
    recordHistory(db, newId, null, status.id, userId, now);
    if (d.tags?.length) setTaskTags(db, newId, d.tags);
    logCreated(db, 'tarefa', newId, userId);
    return newId;
  })();
  return getTask(db, id);
}

/** Edita a tarefa (só os campos enviados) e registra no log de atividades o que mudou. */
export function updateTask(db: DB, id: number, input: unknown, userId: number, now = nowIso()) {
  return tracked(db, 'tarefa', id, () => writeTask(db, id, input, userId, now), userId);
}

function writeTask(db: DB, id: number, input: unknown, userId: number, now: string) {
  const current = db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(id) as
    | (TaskRow & Record<string, unknown>)
    | undefined;
  if (!current) throw notFound('Tarefa');
  const d = sentOnly(updateTaskSchema.parse(input), input);

  const has = (k: keyof typeof d) => Object.prototype.hasOwnProperty.call(d, k) && d[k] !== undefined;
  const pick = <K extends keyof typeof d>(k: K) => (has(k) ? d[k] : current[k as string]);

  for (const [k, label] of [
    ['sector_id', 'Setor'],
    ['requester_id', 'Solicitante'],
    ['assignee_id', 'Responsável'],
  ] as const) {
    if (has(k) && d[k] == null) throw badRequest(`${label} é obrigatório.`);
  }
  if (has('sector_id')) requireRow(db, 'sectors', d.sector_id, 'Setor');
  if (has('requester_id')) requireRow(db, 'users', d.requester_id, 'Solicitante');
  if (has('assignee_id')) requireRow(db, 'users', d.assignee_id, 'Responsável');
  if (has('epic_id')) requireRow(db, 'epics', d.epic_id, 'Épico');

  const outcomeId = (Object.prototype.hasOwnProperty.call(d, 'outcome_id') ? d.outcome_id : current.outcome_id) as
    | number
    | null;
  const epicIdInput = (Object.prototype.hasOwnProperty.call(d, 'epic_id') ? d.epic_id : current.epic_id) as
    | number
    | null;
  const epicId = resolveEpicFromOutcome(db, epicIdInput ?? null, outcomeId ?? null);

  // Trocou de outcome sem informar solicitante: se o atual era o herdado, passa a ser o do novo outcome.
  let requesterId = pick('requester_id') as number;
  if (!has('requester_id') && outcomeId !== current.outcome_id && requesterId === outcomeRequester(db, current.outcome_id as number | null)) {
    requesterId = outcomeRequester(db, outcomeId) ?? requesterId;
  }

  let dates = { started_at: current.started_at, completed_at: current.completed_at };
  const newStatusId = (d.status_id ?? current.status_id) as number;
  const statusChanged = newStatusId !== current.status_id;
  if (statusChanged) dates = applyStatusEntry(dates, activeStatus(db, newStatusId), now);

  // Correções manuais: só valem quando o usuário alterou explicitamente o valor gravado.
  if (Object.prototype.hasOwnProperty.call(d, 'started_at') && d.started_at !== current.started_at) {
    dates.started_at = d.started_at ?? null;
  }
  if (Object.prototype.hasOwnProperty.call(d, 'completed_at') && d.completed_at !== current.completed_at) {
    dates.completed_at = d.completed_at ?? null;
  }

  const text = (k: 'description' | 'notes') =>
    Object.prototype.hasOwnProperty.call(d, k) ? (d[k] ?? null) : current[k];
  const nullable = (
    k: 'estimated_hours' | 'planned_start_date' | 'planned_end_date',
  ) =>
    Object.prototype.hasOwnProperty.call(d, k) ? (d[k] ?? null) : current[k];

  db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET title = ?, description = ?, notes = ?, sector_id = ?, requester_id = ?, assignee_id = ?,
                        epic_id = ?, outcome_id = ?, status_id = ?, priority = ?, estimated_hours = ?,
                        planned_start_date = ?, planned_end_date = ?, board_position = ?,
                        started_at = ?, completed_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      pick('title'),
      text('description'),
      text('notes'),
      pick('sector_id'),
      requesterId,
      pick('assignee_id'),
      epicId,
      outcomeId ?? null,
      newStatusId,
      pick('priority'),
      nullable('estimated_hours'),
      nullable('planned_start_date'),
      nullable('planned_end_date'),
      // Mudou de coluna: entra no fim da nova coluna (a ordem manual é ajustada com moveTask).
      statusChanged ? endOfColumn(db, 'tasks', newStatusId) : current.board_position,
      dates.started_at,
      dates.completed_at,
      now,
      id,
    );
    if (statusChanged) recordHistory(db, id, current.status_id, newStatusId, userId, now);
    if (d.tags !== undefined) setTaskTags(db, id, d.tags);
  })();
  return getTask(db, id);
}

export function changeStatus(db: DB, id: number, statusId: number, userId: number, now = nowIso()) {
  return updateTask(db, id, { status_id: statusId }, userId, now);
}

// ---------------- Ordem manual no quadro (lógica em lib/board.ts) ----------------

/**
 * Tarefas sem posição (gravadas direto no banco: seed, importação) vão para o fim da sua coluna,
 * na ordem de prioridade e prazo.
 */
export function fillMissingBoardPositions(db: DB) {
  return fillMissingPositions(
    db,
    'tasks',
    `CASE priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END,
     planned_end_date IS NULL, planned_end_date, id`,
  );
}

export const moveTaskSchema = moveSchema;

/**
 * Move a tarefa para uma posição do quadro: coluna (status) e lugar dentro dela.
 * Mudança de coluna segue as mesmas regras de status (datas reais e histórico).
 */
export function moveTask(db: DB, id: number, input: unknown, userId: number, now = nowIso()) {
  const { status_id, before_id } = moveTaskSchema.parse(input);
  if (before_id === id) throw badRequest('Posição inválida.');
  return db.transaction(() => {
    const current = db.prepare('SELECT status_id FROM tasks WHERE id = ? AND deleted_at IS NULL').get(id) as
      | { status_id: number }
      | undefined;
    if (!current) throw notFound('Tarefa');
    if (current.status_id !== status_id) updateTask(db, id, { status_id }, userId, now);

    const pos = positionBefore(db, 'tasks', id, status_id, before_id);
    db.prepare('UPDATE tasks SET board_position = ?, updated_at = ? WHERE id = ?').run(pos, now, id);
    return getTask(db, id);
  })();
}

/** Move a tarefa para a lixeira (exclusão lógica). */
export function deleteTask(db: DB, id: number, userId?: number) {
  const now = nowIso();
  const info = db
    .prepare('UPDATE tasks SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(now, userId ?? null, now, id);
  if (info.changes === 0) throw notFound('Tarefa');
  logAction(db, 'tarefa', id, 'movido_lixeira', null, userId);
}

// ---------------- Lixeira ----------------

/** Instante a partir do qual itens excluídos antes dele são removidos definitivamente. */
function trashCutoff(days: number, now: Date) {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

export function listTrash(db: DB, days: number, now = new Date()) {
  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.deleted_at, s.name AS status_name, s.color AS status_color,
              sec.name AS sector_name, asg.name AS assignee_name, del.name AS deleted_by_name
         FROM tasks t
         JOIN statuses s  ON s.id = t.status_id
         JOIN sectors sec ON sec.id = t.sector_id
         JOIN users asg   ON asg.id = t.assignee_id
         LEFT JOIN users del ON del.id = t.deleted_by
        WHERE t.deleted_at IS NOT NULL
        ORDER BY t.deleted_at DESC`,
    )
    .all() as { deleted_at: string }[];
  return rows.map((r) => {
    const purgeAt = new Date(new Date(r.deleted_at).getTime() + days * 86_400_000);
    return {
      ...r,
      purge_at: purgeAt.toISOString(),
      days_left: Math.max(0, Math.ceil((purgeAt.getTime() - now.getTime()) / 86_400_000)),
    };
  });
}

export function restoreTask(db: DB, id: number) {
  const info = db
    .prepare('UPDATE tasks SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL')
    .run(nowIso(), id);
  if (info.changes === 0) throw notFound('Tarefa na lixeira');
  logAction(db, 'tarefa', id, 'restaurado');
  return getTask(db, id);
}

/** Remoção definitiva de UMA tarefa da lixeira (o histórico vai junto, por cascata). */
export function purgeTask(db: DB, id: number) {
  const info = db.transaction(() => {
    if (db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NOT NULL').get(id)) logAction(db, 'tarefa', id, 'excluido');
    return db.prepare('DELETE FROM tasks WHERE id = ? AND deleted_at IS NOT NULL').run(id);
  })();
  if (info.changes === 0) throw notFound('Tarefa na lixeira');
  deleteFlagEvents(db, 'task', [id]);
  removeTaskUploads([id]);
}

/** Esvazia a lixeira. Sem `olderThanDays`, remove tudo; com ele, só o que passou do prazo. */
export function purgeTrash(db: DB, olderThanDays?: number, now = new Date()): number {
  const where =
    olderThanDays === undefined ? 'deleted_at IS NOT NULL' : 'deleted_at IS NOT NULL AND deleted_at < ?';
  const params = olderThanDays === undefined ? [] : [trashCutoff(olderThanDays, now)];
  const ids = (db.prepare(`SELECT id FROM tasks WHERE ${where}`).all(...params) as { id: number }[]).map((r) => r.id);
  if (!ids.length) return 0;
  const info = db.transaction(() => {
    for (const id of ids) logAction(db, 'tarefa', id, 'excluido');
    return db.prepare(`DELETE FROM tasks WHERE ${where}`).run(...params);
  })();
  deleteFlagEvents(db, 'task', ids);
  removeTaskUploads(ids); // imagens dos comentários
  return info.changes;
}
