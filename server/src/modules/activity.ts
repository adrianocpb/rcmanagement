/**
 * Log de atividades: um evento para cada operação de escrita em épicos, outcomes e tarefas,
 * venha ela da interface web, do conector MCP ou de rotinas do sistema (ex.: limpeza da lixeira).
 *
 *  - Quem fez e de onde veio ficam num contexto por requisição (AsyncLocalStorage): a API web
 *    abre o contexto com origem "web", o /mcp com origem "mcp"; fora de requisição, "sistema".
 *    Assim nenhum serviço precisa receber esses dados por parâmetro.
 *  - Edições são registradas por diferença: fotografa o item (campos legíveis: nomes em vez de
 *    ids) antes e depois da gravação e grava só o que mudou ({campo: {de, para}}). Se nada mudou,
 *    nenhum evento é gravado.
 *  - O título e o contexto (épico/outcome) são gravados como estavam no momento: o log continua
 *    legível mesmo que o item seja renomeado ou excluído.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Router } from 'express';
import { z } from 'zod';
import type { DB } from '../db/connection.js';
import { badRequest } from '../lib/http.js';
import { nowIso, startOfLocalDayUtc, todayLocal, toLocalIso, zonedWallTimeToUtc } from '../lib/time.js';

export type ActivityEntity = 'epico' | 'outcome' | 'tarefa';
export type ActivityOrigin = 'web' | 'mcp' | 'sistema' | 'historico';
export const ACTIVITY_ACTIONS = [
  'criado',
  'editado',
  'status_alterado',
  'flag_adicionada',
  'flag_removida',
  'movido_lixeira',
  'restaurado',
  'excluido',
  'comentado',
  'anexo_adicionado',
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];
export type Changes = Record<string, { de: unknown; para: unknown }>;

// ---------------- Quem está agindo ----------------

interface Actor {
  userId: number | null;
  origin: ActivityOrigin;
}
const actorStore = new AsyncLocalStorage<Actor>();

/** Executa `fn` registrando as atividades em nome de `actor` (usado pela API web e pelo /mcp). */
export function runAsActor<T>(actor: Actor, fn: () => T): T {
  return actorStore.run(actor, fn);
}

function currentActor(fallbackUserId?: number | null): Actor {
  const a = actorStore.getStore();
  return { userId: a?.userId ?? fallbackUserId ?? null, origin: a?.origin ?? 'sistema' };
}

// ---------------- Fotografia dos itens ----------------

type Snap = { title: string; context: Record<string, string> | null; fields: Record<string, unknown> };

const TAGS_SQL = `(SELECT group_concat(name, ', ') FROM (SELECT g.name FROM task_tags tt JOIN tags g ON g.id = tt.tag_id
                    WHERE tt.task_id = t.id ORDER BY g.name COLLATE NOCASE))`;

const SNAPSHOT_SQL: Record<ActivityEntity, string> = {
  tarefa: `
    SELECT t.title AS titulo, t.description AS descricao, t.notes AS observacoes, sec.name AS setor,
           rq.name AS solicitante, asg.name AS responsavel, e.name AS epico, o.name AS outcome, s.name AS status,
           t.priority AS prioridade, t.estimated_hours AS horas_estimadas, t.planned_start_date AS inicio_previsto,
           t.planned_end_date AS conclusao_prevista, t.started_at AS inicio_real, t.completed_at AS conclusao_real,
           ${TAGS_SQL} AS tags
      FROM tasks t
      LEFT JOIN sectors sec ON sec.id = t.sector_id
      LEFT JOIN users rq ON rq.id = t.requester_id
      LEFT JOIN users asg ON asg.id = t.assignee_id
      LEFT JOIN epics e ON e.id = t.epic_id
      LEFT JOIN outcomes o ON o.id = t.outcome_id
      LEFT JOIN statuses s ON s.id = t.status_id
     WHERE t.id = ?`,
  outcome: `
    SELECT o.name AS nome, o.description AS descricao, e.name AS epico, u.name AS responsavel, rq.name AS solicitante, s.name AS status,
           o.horizon AS horizonte, o.start_date AS inicio, o.target_date AS data_alvo,
           o.indicator_name AS indicador, o.indicator_unit AS indicador_unidade, o.baseline_value AS indicador_atual,
           o.target_value AS indicador_meta, o.current_value AS indicador_resultado, o.ice_impact AS ice_impacto,
           o.ice_confidence AS ice_confianca, o.ice_ease AS ice_facilidade, o.color AS cor, o.active AS ativo
      FROM outcomes o
      LEFT JOIN epics e ON e.id = o.epic_id
      LEFT JOIN users u ON u.id = o.owner_id
      LEFT JOIN users rq ON rq.id = o.requester_id
      LEFT JOIN statuses s ON s.id = o.status_id
     WHERE o.id = ?`,
  epico: `
    SELECT ep.name AS nome, ep.description AS descricao, ep.okr AS okr, u.name AS responsavel, s.name AS status,
           ep.horizon AS horizonte, ep.start_date AS inicio, ep.end_date AS fim, ep.active AS ativo
      FROM epics ep
      LEFT JOIN users u ON u.id = ep.owner_id
      LEFT JOIN statuses s ON s.id = ep.status_id
     WHERE ep.id = ?`,
};

/** Campos que mudam junto com o status (datas reais): não transformam uma troca de status em "editado". */
const STATUS_DERIVED = new Set(['inicio_real', 'conclusao_real']);

function snapshot(db: DB, type: ActivityEntity, id: number): Snap | null {
  const row = db.prepare(SNAPSHOT_SQL[type]).get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const fields = { ...row };
  if ('ativo' in fields) fields.ativo = !!fields.ativo;
  if (type === 'tarefa') {
    return {
      title: String(row.titulo),
      context: compact({ epico: row.epico, outcome: row.outcome }),
      fields,
    };
  }
  return { title: String(row.nome), context: type === 'outcome' ? compact({ epico: row.epico }) : null, fields };
}

function compact(o: Record<string, unknown>) {
  const entries = Object.entries(o).filter(([, v]) => v != null) as [string, string][];
  return entries.length ? Object.fromEntries(entries) : null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function diff(before: Snap, after: Snap): Changes {
  const out: Changes = {};
  for (const k of Object.keys(after.fields)) {
    if (!same(before.fields[k], after.fields[k])) out[k] = { de: before.fields[k] ?? null, para: after.fields[k] ?? null };
  }
  return out;
}

// ---------------- Gravação ----------------

function insert(db: DB, type: ActivityEntity, id: number, snap: Snap, action: ActivityAction, changes: Changes | null, userId?: number | null) {
  const actor = currentActor(userId);
  const userName = actor.userId
    ? ((db.prepare('SELECT name FROM users WHERE id = ?').get(actor.userId) as { name: string } | undefined)?.name ?? null)
    : null;
  db.prepare(
    `INSERT INTO activity_log (occurred_at, entity_type, entity_id, entity_title, context, action, changes, user_id, user_name, origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    nowIso(),
    type,
    id,
    snap.title,
    snap.context ? JSON.stringify(snap.context) : null,
    action,
    changes && Object.keys(changes).length ? JSON.stringify(changes) : null,
    actor.userId,
    userName,
    actor.origin,
  );
}

/** Registra a criação de um item (com os campos preenchidos, de vazio → valor). */
export function logCreated(db: DB, type: ActivityEntity, id: number, userId?: number | null) {
  const snap = snapshot(db, type, id);
  if (!snap) return;
  const changes: Changes = {};
  for (const [k, v] of Object.entries(snap.fields)) {
    if (v != null && v !== '' && !(k === 'ativo' && v === true)) changes[k] = { de: null, para: v };
  }
  insert(db, type, id, snap, 'criado', changes, userId);
}

/**
 * Executa uma gravação e registra o que mudou no item. Sem mudança de fato, nada é registrado.
 * Troca de status (com ou sem as datas reais que a acompanham) vira "status_alterado"; o resto, "editado".
 */
export function tracked<T>(db: DB, type: ActivityEntity, id: number, write: () => T, userId?: number | null): T {
  return db.transaction(() => {
    const before = snapshot(db, type, id);
    const result = write();
    const after = before && snapshot(db, type, id);
    if (before && after) {
      const changes = diff(before, after);
      const keys = Object.keys(changes);
      if (keys.length) {
        const statusOnly = 'status' in changes && keys.every((k) => k === 'status' || STATUS_DERIVED.has(k));
        insert(db, type, id, after, statusOnly ? 'status_alterado' : 'editado', changes, userId);
      }
    }
    return result;
  })();
}

/**
 * Registra uma ação sem diferença de campos (lixeira, restauração, exclusão, flag, comentário, anexo).
 * Para "excluido", chame ANTES de apagar (o item precisa existir para o título ser lido).
 */
export function logAction(db: DB, type: ActivityEntity, id: number, action: ActivityAction, changes?: Changes | null, userId?: number | null) {
  const snap = snapshot(db, type, id);
  if (snap) insert(db, type, id, snap, action, changes ?? null, userId);
}

// ---------------- Consulta ----------------

const OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Converte um limite de período em instante UTC. Sem fuso explícito, a data/hora é lida no fuso da
 * aplicação (America/Sao_Paulo). `end` = limite final inclusivo na precisão informada
 * (dia inteiro, minuto ou segundo); retorna o instante EXCLUSIVO logo após.
 */
export function periodBoundary(value: string, end: boolean): string {
  const v = value.trim();
  if (OFFSET_RE.test(v)) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw badRequest(`Data/hora inválida: "${value}".`);
    return new Date(d.getTime() + (end ? 1 : 0)).toISOString();
  }
  const m = v.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/);
  if (!m) throw badRequest(`Data/hora inválida: "${value}". Use AAAA-MM-DD ou AAAA-MM-DDTHH:MM.`);
  const [, date, hh, mm, ss] = m;
  const start = zonedWallTimeToUtc(date, hh ? `${hh}:${mm}:${ss ?? '00'}` : '00:00:00');
  if (Number.isNaN(start.getTime())) throw badRequest(`Data/hora inválida: "${value}".`);
  if (!end) return start.toISOString();
  const stepMs = !hh ? 86_400_000 : ss === undefined ? 60_000 : 1_000;
  // Dia inteiro: usa a meia-noite seguinte no fuso (correto mesmo com horário de verão).
  if (!hh) {
    const next = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + 1)).toISOString().slice(0, 10);
    return zonedWallTimeToUtc(next, '00:00:00').toISOString();
  }
  return new Date(start.getTime() + stepMs).toISOString();
}

export const activityFilterSchema = z.object({
  desde: z.string().max(40).optional(),
  ate: z.string().max(40).optional(),
  entidade_tipo: z.enum(['epico', 'outcome', 'tarefa']).optional(),
  entidade_id: z.coerce.number().int().positive().optional(),
  usuario_id: z.coerce.number().int().positive().optional(),
  origem: z.enum(['web', 'mcp', 'sistema', 'historico']).optional(),
  limite: z.coerce.number().int().min(1).max(1000).optional(),
});
export type ActivityFilter = z.infer<typeof activityFilterSchema>;

type LogRow = {
  id: number;
  occurred_at: string;
  entity_type: ActivityEntity;
  entity_id: number;
  entity_title: string;
  context: string | null;
  action: ActivityAction;
  changes: string | null;
  user_id: number | null;
  user_name: string | null;
  origin: ActivityOrigin;
};

/** Atividades de um período, em ordem cronológica, com resumo por ação e por tipo de item. */
export function listActivity(db: DB, input: unknown, now = new Date()) {
  const f = activityFilterSchema.parse(input ?? {});
  const from = f.desde ? periodBoundary(f.desde, false) : startOfLocalDayUtc(todayLocal(now));
  const to = f.ate ? periodBoundary(f.ate, true) : null;
  const where = ['occurred_at >= ?'];
  const params: unknown[] = [from];
  if (to) {
    where.push('occurred_at < ?');
    params.push(to);
  }
  if (f.entidade_tipo) {
    where.push('entity_type = ?');
    params.push(f.entidade_tipo);
  }
  if (f.entidade_id) {
    where.push('entity_id = ?');
    params.push(f.entidade_id);
  }
  if (f.usuario_id) {
    where.push('user_id = ?');
    params.push(f.usuario_id);
  }
  if (f.origem) {
    where.push('origin = ?');
    params.push(f.origem);
  }
  const cond = where.join(' AND ');
  const limit = f.limite ?? 200;
  const rows = db
    .prepare(`SELECT * FROM activity_log WHERE ${cond} ORDER BY occurred_at, id LIMIT ?`)
    .all(...params, limit) as LogRow[];
  const count = (col: string) =>
    Object.fromEntries(
      (db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM activity_log WHERE ${cond} GROUP BY ${col} ORDER BY n DESC, k`).all(...params) as {
        k: string;
        n: number;
      }[]).map((r) => [r.k, r.n]),
    );
  const porAcao = count('action');
  const total = Object.values(porAcao).reduce((s, n) => s + n, 0);
  return {
    periodo: { desde: toLocalIso(from), ate: to ? toLocalIso(new Date(new Date(to).getTime() - 1)) : toLocalIso(now), fuso: 'America/Sao_Paulo' },
    resumo: {
      total,
      exibidos: rows.length,
      truncado: total > rows.length,
      por_acao: porAcao,
      por_entidade: count('entity_type'),
      por_origem: count('origin'),
      itens_distintos: (db.prepare(`SELECT COUNT(DISTINCT entity_type || ':' || entity_id) AS n FROM activity_log WHERE ${cond}`).get(...params) as { n: number }).n,
    },
    atividades: rows.map((r) => ({
      quando: toLocalIso(r.occurred_at),
      tipo: r.entity_type,
      id: r.entity_id,
      titulo: r.entity_title,
      contexto: r.context ? JSON.parse(r.context) : null,
      acao: r.action,
      campos_alterados: r.changes ? JSON.parse(r.changes) : null,
      usuario: r.user_id || r.user_name ? { id: r.user_id, nome: r.user_name } : null,
      origem: r.origin,
    })),
  };
}

/** GET /api/activity — mesmos filtros da ferramenta MCP "atividades". */
export function activityRouter(db: DB) {
  const r = Router();
  r.get('/', (req, res) => res.json(listActivity(db, req.query)));
  return r;
}
