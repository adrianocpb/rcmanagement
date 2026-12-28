/**
 * Migrations versionadas. Cada entrada é aplicada uma única vez, em ordem, e registrada em
 * schema_migrations. Para evoluir o banco, adicione uma nova entrada ao final — nunca altere
 * uma migration já aplicada.
 */
import { legacyStatusToColumnSql } from '../lib/board.js';

/**
 * Carga inicial do log de atividades a partir do que já existia: criação de épicos e outcomes,
 * histórico de status das tarefas, flags e itens hoje na lixeira (origem "historico").
 * Só roda em banco sem eventos (migration 018 e seed).
 */
export const BACKFILL_ACTIVITY_SQL = `
INSERT INTO activity_log (occurred_at, entity_type, entity_id, entity_title, context, action, changes, user_id, user_name, origin)
SELECT occurred_at, entity_type, entity_id, entity_title, context, action, changes, user_id, user_name, 'historico' FROM (
  SELECT ep.created_at AS occurred_at, 'epico' AS entity_type, ep.id AS entity_id, ep.name AS entity_title, NULL AS context,
         'criado' AS action, NULL AS changes, NULL AS user_id, NULL AS user_name
    FROM epics ep
  UNION ALL
  SELECT o.created_at, 'outcome', o.id, o.name, json_object('epico', e.name), 'criado', NULL, NULL, NULL
    FROM outcomes o JOIN epics e ON e.id = o.epic_id
  UNION ALL
  SELECT h.changed_at, 'tarefa', t.id, t.title,
         CASE WHEN e.name IS NULL AND o.name IS NULL THEN NULL
              WHEN o.name IS NULL THEN json_object('epico', e.name)
              ELSE json_object('epico', e.name, 'outcome', o.name) END,
         CASE WHEN h.from_status_id IS NULL THEN 'criado' ELSE 'status_alterado' END,
         json_object('status', json_object('de', sf.name, 'para', st.name)), h.changed_by, u.name
    FROM task_status_history h
    JOIN tasks t ON t.id = h.task_id
    LEFT JOIN epics e ON e.id = t.epic_id
    LEFT JOIN outcomes o ON o.id = t.outcome_id
    LEFT JOIN statuses sf ON sf.id = h.from_status_id
    LEFT JOIN statuses st ON st.id = h.to_status_id
    LEFT JOIN users u ON u.id = h.changed_by
  UNION ALL
  SELECT f.created_at, CASE f.entity_type WHEN 'task' THEN 'tarefa' ELSE 'outcome' END, f.entity_id,
         COALESCE(t.title, o.name), NULL,
         CASE f.action WHEN 'add' THEN 'flag_adicionada' ELSE 'flag_removida' END,
         CASE WHEN f.note IS NULL THEN NULL
              WHEN f.action = 'add' THEN json_object('motivo', json_object('de', NULL, 'para', f.note))
              ELSE json_object('observacao', json_object('de', NULL, 'para', f.note)) END,
         f.user_id, u.name
    FROM flag_events f
    LEFT JOIN tasks t ON f.entity_type = 'task' AND t.id = f.entity_id
    LEFT JOIN outcomes o ON f.entity_type = 'outcome' AND o.id = f.entity_id
    LEFT JOIN users u ON u.id = f.user_id
   WHERE COALESCE(t.title, o.name) IS NOT NULL
  UNION ALL
  SELECT t.deleted_at, 'tarefa', t.id, t.title, NULL, 'movido_lixeira', NULL, t.deleted_by, u.name
    FROM tasks t LEFT JOIN users u ON u.id = t.deleted_by WHERE t.deleted_at IS NOT NULL
  UNION ALL
  SELECT o.deleted_at, 'outcome', o.id, o.name, NULL, 'movido_lixeira', NULL, o.deleted_by, u.name
    FROM outcomes o LEFT JOIN users u ON u.id = o.deleted_by WHERE o.deleted_at IS NOT NULL
  UNION ALL
  SELECT ep.deleted_at, 'epico', ep.id, ep.name, NULL, 'movido_lixeira', NULL, ep.deleted_by, u.name
    FROM epics ep LEFT JOIN users u ON u.id = ep.deleted_by WHERE ep.deleted_at IS NOT NULL
)
WHERE NOT EXISTS (SELECT 1 FROM activity_log)
ORDER BY occurred_at;
`;

export const migrations: {
  id: string;
  sql: string;
  /** Recria tabelas referenciadas por chaves estrangeiras (procedimento oficial do SQLite). */
  foreignKeysOff?: boolean;
}[] = [
  {
    id: '001_initial',
    sql: `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE TABLE sessions (
  token      TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE sectors (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);

CREATE TABLE statuses (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name                 TEXT    NOT NULL,
  color                TEXT    NOT NULL DEFAULT '#64748b',
  position             INTEGER NOT NULL DEFAULT 0,
  is_default           INTEGER NOT NULL DEFAULT 0, -- status sugerido para novas tarefas
  is_start_status      INTEGER NOT NULL DEFAULT 0, -- entrar nele preenche data de início real
  is_completion_status INTEGER NOT NULL DEFAULT 0, -- entrar nele preenche data de conclusão real
  active               INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL
);
CREATE INDEX idx_statuses_position ON statuses(position);

CREATE TABLE epics (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  description TEXT,
  okr         TEXT,
  owner_id    INTEGER REFERENCES users(id),
  status      TEXT    NOT NULL DEFAULT 'planejado'
              CHECK (status IN ('planejado', 'em_andamento', 'concluido', 'cancelado')),
  start_date  TEXT,
  end_date    TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE TABLE outcomes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  epic_id         INTEGER NOT NULL REFERENCES epics(id),
  name            TEXT    NOT NULL,
  description     TEXT,
  owner_id        INTEGER REFERENCES users(id),
  status          TEXT    NOT NULL DEFAULT 'planejado'
                  CHECK (status IN ('planejado', 'em_andamento', 'concluido', 'cancelado')),
  start_date      TEXT,
  target_date     TEXT,
  indicator_name  TEXT,
  indicator_unit  TEXT,
  baseline_value  REAL,
  target_value    REAL,
  current_value   REAL,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
);
CREATE INDEX idx_outcomes_epic ON outcomes(epic_id);

CREATE TABLE tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  title               TEXT    NOT NULL,
  description         TEXT,
  notes               TEXT,
  sector_id           INTEGER NOT NULL REFERENCES sectors(id),
  requester_id        INTEGER NOT NULL REFERENCES users(id),
  assignee_id         INTEGER NOT NULL REFERENCES users(id),
  epic_id             INTEGER REFERENCES epics(id),
  outcome_id          INTEGER REFERENCES outcomes(id),
  status_id           INTEGER NOT NULL REFERENCES statuses(id),
  priority            TEXT    NOT NULL DEFAULT 'media'
                      CHECK (priority IN ('baixa', 'media', 'alta', 'urgente')),
  estimated_hours     REAL,
  planned_start_date  TEXT,              -- YYYY-MM-DD
  planned_end_date    TEXT,              -- YYYY-MM-DD
  started_at          TEXT,              -- instante UTC: data de início real
  completed_at        TEXT,              -- instante UTC: data de conclusão real
  created_by          INTEGER REFERENCES users(id),
  created_at          TEXT    NOT NULL,  -- instante UTC: data de criação (imutável)
  updated_at          TEXT    NOT NULL,
  deleted_at          TEXT               -- exclusão lógica
);
CREATE INDEX idx_tasks_status       ON tasks(status_id);
CREATE INDEX idx_tasks_assignee     ON tasks(assignee_id);
CREATE INDEX idx_tasks_requester    ON tasks(requester_id);
CREATE INDEX idx_tasks_sector       ON tasks(sector_id);
CREATE INDEX idx_tasks_epic         ON tasks(epic_id);
CREATE INDEX idx_tasks_outcome      ON tasks(outcome_id);
CREATE INDEX idx_tasks_created_at   ON tasks(created_at);
CREATE INDEX idx_tasks_completed_at ON tasks(completed_at);
CREATE INDEX idx_tasks_planned_end  ON tasks(planned_end_date);

CREATE TABLE task_status_history (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_status_id INTEGER REFERENCES statuses(id), -- NULL = criação da tarefa
  to_status_id   INTEGER NOT NULL REFERENCES statuses(id),
  changed_by     INTEGER REFERENCES users(id),
  changed_at     TEXT    NOT NULL
);
CREATE INDEX idx_history_task      ON task_status_history(task_id, changed_at);
CREATE INDEX idx_history_to_status ON task_status_history(to_status_id, changed_at);
`,
  },
  {
    // Priorização ICE: Impacto, Confiança e Facilidade (1–10). O ICE score é calculado pelo próprio
    // banco (coluna gerada = impacto × confiança × facilidade) e fica nulo enquanto faltar algum fator.
    id: '002_ice_score',
    sql: `
ALTER TABLE tasks ADD COLUMN ice_impact     INTEGER CHECK (ice_impact BETWEEN 1 AND 10);
ALTER TABLE tasks ADD COLUMN ice_confidence INTEGER CHECK (ice_confidence BETWEEN 1 AND 10);
ALTER TABLE tasks ADD COLUMN ice_ease       INTEGER CHECK (ice_ease BETWEEN 1 AND 10);
ALTER TABLE tasks ADD COLUMN ice_score      INTEGER GENERATED ALWAYS AS (ice_impact * ice_confidence * ice_ease) VIRTUAL;

ALTER TABLE outcomes ADD COLUMN ice_impact     INTEGER CHECK (ice_impact BETWEEN 1 AND 10);
ALTER TABLE outcomes ADD COLUMN ice_confidence INTEGER CHECK (ice_confidence BETWEEN 1 AND 10);
ALTER TABLE outcomes ADD COLUMN ice_ease       INTEGER CHECK (ice_ease BETWEEN 1 AND 10);
ALTER TABLE outcomes ADD COLUMN ice_score      INTEGER GENERATED ALWAYS AS (ice_impact * ice_confidence * ice_ease) VIRTUAL;
`,
  },
  {
    // WIP configurável por status (sem depender do nome): o Backlog — status padrão de novas
    // tarefas — e os status de conclusão começam fora do WIP.
    id: '003_status_counts_in_wip',
    sql: `
ALTER TABLE statuses ADD COLUMN counts_in_wip INTEGER NOT NULL DEFAULT 1;
UPDATE statuses SET counts_in_wip = 0 WHERE is_default = 1 OR is_completion_status = 1;
`,
  },
  {
    // "Encerra sem entrega" (ex.: Cancelado): a tarefa sai de atrasos, WIP e Aging, mas não conta
    // como entrega (Throughput, Cycle/Lead Time) nem entra no progresso de épicos/outcomes.
    id: '004_status_is_cancel',
    sql: `ALTER TABLE statuses ADD COLUMN is_cancel_status INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    // Lixeira: quem excluiu a tarefa (a data já existe em deleted_at).
    id: '005_tasks_deleted_by',
    sql: `
ALTER TABLE tasks ADD COLUMN deleted_by INTEGER REFERENCES users(id);
CREATE INDEX idx_tasks_deleted_at ON tasks(deleted_at);
`,
  },
  {
    // Perfil "Solicitante" (requester) e setor do usuário. O SQLite não altera CHECK de tabela
    // existente, então a tabela users é recriada preservando os dados (chaves estrangeiras
    // desligadas durante a troca e verificadas ao final).
    id: '006_users_requester_role_and_sector',
    foreignKeysOff: true,
    sql: `
CREATE TABLE users_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user', 'requester')),
  sector_id     INTEGER REFERENCES sectors(id),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
INSERT INTO users_new (id, name, email, password_hash, role, active, created_at, updated_at)
  SELECT id, name, email, password_hash, role, active, created_at, updated_at FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
`,
  },
  {
    // Solicitações de melhoria (porta de entrada) e seus anexos.
    id: '007_improvement_requests',
    sql: `
CREATE TABLE requests (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  title             TEXT    NOT NULL,
  description       TEXT    NOT NULL,
  benefit           TEXT    NOT NULL,               -- como melhora o dia a dia / a empresa
  success_indicator TEXT,                           -- como saberemos que deu certo
  link              TEXT,
  sector_id         INTEGER REFERENCES sectors(id),
  requester_id      INTEGER NOT NULL REFERENCES users(id),
  status            TEXT    NOT NULL DEFAULT 'aguardando'
                    CHECK (status IN ('aguardando', 'info', 'aprovada', 'recusada')),
  decision_note     TEXT,                           -- motivo da recusa / informação pedida
  decided_by        INTEGER REFERENCES users(id),
  decided_at        TEXT,
  converted_type    TEXT CHECK (converted_type IN ('task', 'outcome', 'epic')),
  converted_id      INTEGER,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL
);
CREATE INDEX idx_requests_status    ON requests(status);
CREATE INDEX idx_requests_requester ON requests(requester_id);
CREATE INDEX idx_requests_converted ON requests(converted_type, converted_id);

CREATE TABLE request_attachments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id   INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  filename     TEXT    NOT NULL,   -- nome original
  stored_name  TEXT    NOT NULL,   -- nome no disco (aleatório)
  mime_type    TEXT    NOT NULL,
  size         INTEGER NOT NULL,
  created_at   TEXT    NOT NULL
);
CREATE INDEX idx_request_attachments_request ON request_attachments(request_id);
`,
  },
  {
    // ICE sai das tarefas (continua nos outcomes). Tarefas ganham posição manual dentro da coluna do
    // quadro, para o PO priorizar a ordem; inicializada com a ordem anterior (prioridade e prazo).
    id: '008_tasks_board_position_no_ice',
    sql: `
ALTER TABLE tasks DROP COLUMN ice_score;
ALTER TABLE tasks DROP COLUMN ice_impact;
ALTER TABLE tasks DROP COLUMN ice_confidence;
ALTER TABLE tasks DROP COLUMN ice_ease;
ALTER TABLE tasks ADD COLUMN board_position REAL;
UPDATE tasks SET board_position = 1024 * (
  SELECT rn FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY status_id
      ORDER BY CASE priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END,
               planned_end_date IS NULL, planned_end_date, id
    ) AS rn FROM tasks
  ) x WHERE x.id = tasks.id
);
CREATE INDEX idx_tasks_board ON tasks(status_id, board_position);
`,
  },
  {
    // Comentários nas tarefas (texto com links) e imagens anexadas a cada comentário.
    id: '009_task_comments',
    sql: `
CREATE TABLE task_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_task_comments_task ON task_comments(task_id, created_at);
CREATE TABLE task_comment_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES task_comments(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_task_comment_images_comment ON task_comment_images(comment_id);
`,
  },
  {
    // Comentários passam a aceitar anexos de qualquer tipo permitido (PDF, Word, Excel...), não só imagens.
    id: '010_task_comment_files',
    sql: `
ALTER TABLE task_comment_images RENAME TO task_comment_files;
DROP INDEX idx_task_comment_images_comment;
CREATE INDEX idx_task_comment_files_comment ON task_comment_files(comment_id);
`,
  },
  {
    // Cor do outcome (tag nos cards e na lista de tarefas). Distribui a paleta entre os existentes.
    id: '011_outcomes_color',
    sql: `
ALTER TABLE outcomes ADD COLUMN color TEXT;
UPDATE outcomes SET color = (
  SELECT CASE (x.rn - 1) % 10 WHEN 0 THEN 'azul' WHEN 1 THEN 'verde' WHEN 2 THEN 'roxo' WHEN 3 THEN 'rosa' WHEN 4 THEN 'laranja' WHEN 5 THEN 'turquesa' WHEN 6 THEN 'amarelo' WHEN 7 THEN 'indigo' WHEN 8 THEN 'marrom' WHEN 9 THEN 'oliva' END
    FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY epic_id, id) AS rn FROM outcomes) x
   WHERE x.id = outcomes.id
);
`,
  },
  {
    // Épicos e outcomes passam a usar as mesmas colunas (status) das tarefas, com quadro Kanban
    // e ordem manual. A coluna antiga "status" (planejado/em andamento/...) deixa de ser usada.
    id: '012_epics_outcomes_board',
    sql: `
ALTER TABLE epics ADD COLUMN status_id INTEGER REFERENCES statuses(id);
ALTER TABLE epics ADD COLUMN board_position REAL;
ALTER TABLE outcomes ADD COLUMN status_id INTEGER REFERENCES statuses(id);
ALTER TABLE outcomes ADD COLUMN board_position REAL;
${legacyStatusToColumnSql('epics')}
${legacyStatusToColumnSql('outcomes')}
CREATE INDEX idx_epics_board ON epics(status_id, board_position);
CREATE INDEX idx_outcomes_board ON outcomes(status_id, board_position);
`,
  },
  {
    // Lixeira para épicos e outcomes; flag (marcador de bloqueio) em tarefas e outcomes.
    id: '013_trash_epics_outcomes_and_flags',
    sql: `
ALTER TABLE epics ADD COLUMN deleted_at TEXT;
ALTER TABLE epics ADD COLUMN deleted_by INTEGER REFERENCES users(id);
ALTER TABLE outcomes ADD COLUMN deleted_at TEXT;
ALTER TABLE outcomes ADD COLUMN deleted_by INTEGER REFERENCES users(id);

ALTER TABLE tasks ADD COLUMN flagged_at TEXT;
ALTER TABLE tasks ADD COLUMN flag_reason TEXT;
ALTER TABLE tasks ADD COLUMN flagged_by INTEGER REFERENCES users(id);
ALTER TABLE outcomes ADD COLUMN flagged_at TEXT;
ALTER TABLE outcomes ADD COLUMN flag_reason TEXT;
ALTER TABLE outcomes ADD COLUMN flagged_by INTEGER REFERENCES users(id);

-- Histórico de flags (colocar/retirar). entity_type: 'task' ou 'outcome'.
CREATE TABLE flag_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT    NOT NULL CHECK (entity_type IN ('task', 'outcome')),
  entity_id   INTEGER NOT NULL,
  action      TEXT    NOT NULL CHECK (action IN ('add', 'remove')),
  note        TEXT,
  user_id     INTEGER REFERENCES users(id),
  created_at  TEXT    NOT NULL
);
CREATE INDEX idx_flag_events_entity ON flag_events(entity_type, entity_id, created_at);
`,
  },
  {
    // Tokens de integração (conector MCP do Claude). Guarda só o hash SHA-256 do token.
    id: '014_api_tokens',
    sql: `
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  token_hash   TEXT    NOT NULL UNIQUE,
  token_hint   TEXT    NOT NULL,            -- últimos caracteres, para reconhecer o token na lista
  user_id      INTEGER NOT NULL REFERENCES users(id), -- as ações feitas com o token ficam em nome deste usuário
  created_by   INTEGER REFERENCES users(id),
  created_at   TEXT    NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);
`,
  },
  {
    // Tags livres nas tarefas (ex.: fornecedor "Kynera"), para filtros e indicadores.
    id: '015_task_tags',
    sql: `
CREATE TABLE tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  color      TEXT,
  created_at TEXT    NOT NULL
);
CREATE TABLE task_tags (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, tag_id)
);
CREATE INDEX idx_task_tags_tag ON task_tags(tag_id);
`,
  },
  {
    // Horizonte estratégico (modelo dos 3 horizontes) em épicos e outcomes.
    id: '016_horizons',
    sql: `
ALTER TABLE epics ADD COLUMN horizon TEXT CHECK (horizon IN ('H1', 'H2', 'H3'));
ALTER TABLE outcomes ADD COLUMN horizon TEXT CHECK (horizon IN ('H1', 'H2', 'H3'));
`,
  },
  {
    // Comentários (texto e anexos) também nos outcomes — mesma estrutura dos comentários das tarefas.
    id: '017_outcome_comments',
    sql: `
CREATE TABLE outcome_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outcome_id INTEGER NOT NULL REFERENCES outcomes(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_outcome_comments_outcome ON outcome_comments(outcome_id, created_at);
CREATE TABLE outcome_comment_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES outcome_comments(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_outcome_comment_files_comment ON outcome_comment_files(comment_id);
`,
  },
  {
    // Log de atividades (auditoria) de épicos, outcomes e tarefas + carga inicial a partir do histórico.
    id: '018_activity_log',
    sql: `
CREATE TABLE activity_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at  TEXT    NOT NULL,                 -- instante UTC
  entity_type  TEXT    NOT NULL CHECK (entity_type IN ('epico', 'outcome', 'tarefa')),
  entity_id    INTEGER NOT NULL,                 -- sem FK: o log sobrevive à exclusão do item
  entity_title TEXT    NOT NULL,                 -- título no momento do evento
  context      TEXT,                             -- JSON {epico, outcome} no momento do evento
  action       TEXT    NOT NULL CHECK (action IN ('criado', 'editado', 'status_alterado', 'flag_adicionada',
                                                   'flag_removida', 'movido_lixeira', 'restaurado', 'excluido')),
  changes      TEXT,                             -- JSON {campo: {de, para}}
  user_id      INTEGER,
  user_name    TEXT,
  origin       TEXT    NOT NULL CHECK (origin IN ('web', 'mcp', 'sistema', 'historico'))
);
CREATE INDEX idx_activity_when   ON activity_log(occurred_at);
CREATE INDEX idx_activity_entity ON activity_log(entity_type, entity_id, occurred_at);
CREATE INDEX idx_activity_user   ON activity_log(user_id, occurred_at);
${BACKFILL_ACTIVITY_SQL}
`,
  },
  {
    // Comentários e anexos entram no log de atividades: novas ações "comentado" e "anexo_adicionado".
    // O SQLite não altera CHECK; a tabela é recriada com os mesmos dados (nada a referencia).
    id: '019_activity_comment_actions',
    sql: `
CREATE TABLE activity_log_new (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at  TEXT    NOT NULL,
  entity_type  TEXT    NOT NULL CHECK (entity_type IN ('epico', 'outcome', 'tarefa')),
  entity_id    INTEGER NOT NULL,
  entity_title TEXT    NOT NULL,
  context      TEXT,
  action       TEXT    NOT NULL CHECK (action IN ('criado', 'editado', 'status_alterado', 'flag_adicionada',
                                                   'flag_removida', 'movido_lixeira', 'restaurado', 'excluido',
                                                   'comentado', 'anexo_adicionado')),
  changes      TEXT,
  user_id      INTEGER,
  user_name    TEXT,
  origin       TEXT    NOT NULL CHECK (origin IN ('web', 'mcp', 'sistema', 'historico'))
);
INSERT INTO activity_log_new SELECT id, occurred_at, entity_type, entity_id, entity_title, context, action, changes,
       user_id, user_name, origin FROM activity_log;
DROP TABLE activity_log;
ALTER TABLE activity_log_new RENAME TO activity_log;
CREATE INDEX idx_activity_when   ON activity_log(occurred_at);
CREATE INDEX idx_activity_entity ON activity_log(entity_type, entity_id, occurred_at);
CREATE INDEX idx_activity_user   ON activity_log(user_id, occurred_at);
`,
  },
  {
    // Solicitante do outcome (opcional): as tarefas ligadas a ele herdam essa pessoa.
    id: '020_outcome_requester',
    sql: `
ALTER TABLE outcomes ADD COLUMN requester_id INTEGER REFERENCES users(id);
`,
  },
];

