/**
 * Servidor MCP (Model Context Protocol) em /mcp: permite conectar o sistema ao Claude como conector
 * personalizado. O Claude lê épicos, outcomes e tarefas, procura duplicados e cria/edita itens.
 *
 *  - Autenticação: "Authorization: Bearer <token>" (tokens em Administração → Integrações). As ações
 *    ficam registradas em nome do usuário dono do token.
 *  - Sem estado (stateless): cada requisição HTTP cria um servidor e um transporte novos.
 *  - Ferramentas de escrita são marcadas como tal (readOnlyHint: false), para o Claude pedir
 *    aprovação antes de chamá-las. Não há ferramenta de exclusão (nem de comentários ou anexos).
 *  - Comentários e anexos (tarefas e outcomes) usam o mesmo serviço da web: aparecem na aba de
 *    Comentários, contam em comments_count e entram no log de atividades. Os anexos chegam em
 *    base64 (só PDF, Word, Excel e PowerPoint; até MCP_MAX_FILE_BYTES cada).
 *  - As regras são as mesmas da interface: as ferramentas chamam os mesmos serviços.
 */
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import type { DB } from '../db/connection.js';
import type { AuthUser } from '../lib/auth.js';
import { setFlag } from '../lib/flags.js';
import { badRequest, HttpError, notFound } from '../lib/http.js';
import { nowIso, toLocalIso } from '../lib/time.js';
import { listActivity, runAsActor } from './activity.js';
import { OUTCOME_COLORS } from '../lib/colors.js';
import { HORIZONS } from '../lib/horizons.js';
import { ALLOWED_TYPES } from '../lib/files.js';
import {
  addFilesToComment,
  cleanFilename,
  commentItemId,
  createComment,
  listComments,
  MAX_FILES,
  type CommentKind,
  type FilesValidator,
  type UploadedFile,
} from './comments.js';
import { createEpic, getEpic, listEpics, updateEpic } from './epics.js';
import { listTags } from './tags.js';
import { userFromToken } from './integrations.js';
import { createOutcome, getOutcome, listOutcomes, updateOutcome } from './outcomes.js';
import { createTask, getTask, listTasks, updateTask } from './tasks/service.js';

const INSTRUCTIONS = `Sistema "Gestão de Melhorias" (RC+): épicos (estratégicos, ligados a um OKR) → outcomes
(resultados de negócio com indicador: Atual → Meta, e o Resultado alcançado) → tarefas (entregas). Todos usam as mesmas
colunas (status) do quadro Kanban. Épicos e outcomes podem ter um horizonte (modelo dos 3 horizontes):
H1 = negócio atual (core), H2 = expansão/emergente, H3 = novas apostas de futuro.
Boas práticas:
1. Chame "contexto" para conhecer status, setores e pessoas (ids) antes de criar ou editar.
2. Antes de criar qualquer item, use "buscar" para verificar se já existe algo igual ou parecido.
3. Ligue cada outcome ao épico certo e cada tarefa ao outcome certo (a tarefa herda o épico e,
   se você não informar outro, o solicitante do outcome).
4. Antes de chamar uma ferramenta que grava (criar_*, atualizar_*, flag, comentar, anexar_arquivo), mostre ao
   usuário exatamente o que será gravado (o texto do comentário; nome, tipo e tamanho do arquivo e onde ele
   será anexado) e espere a confirmação dele.
5. Para saber O QUE MUDOU em um período (ex.: "resumo do dia", "o que fiz hoje", "o que mudou esta semana"),
   use "atividades": é o log de tudo o que foi criado, editado, movido de status, marcado com flag, enviado à
   lixeira, restaurado ou excluído, pela web ou por este conector, com quem fez e o "de → para" de cada campo.
   Sem parâmetros, traz o dia de hoje (00:00 até agora, horário de São Paulo). As listagens e o "detalhe"
   também trazem criado_em e atualizado_em de cada item.
6. Comentários existem em tarefas e outcomes: "listar_comentarios" lê, "comentar" escreve (em nome do dono do
   token) e "anexar_arquivo" anexa PDF, Word (.docx), Excel (.xlsx) ou PowerPoint (.pptx), de até 20 MB, a um
   comentário seu ou direto ao item. Ids de comentário são por tipo: informe sempre o "tipo".
Datas e horas são no fuso America/Sao_Paulo.`;

// ---------------- Formatação compacta das respostas ----------------

type Row = Record<string, unknown>;

/** Criação e última alteração, em horário de São Paulo. */
const stamps = (r: Row) => ({
  criado_em: toLocalIso(r.created_at as string | null),
  atualizado_em: toLocalIso(r.updated_at as string | null),
});

const epicSummary = (e: Row) => ({
  id: e.id,
  nome: e.name,
  horizonte: e.horizon,
  okr: e.okr,
  status: e.status_name,
  responsavel: e.owner_name,
  outcomes: e.outcomes_count,
  tarefas_concluidas: `${e.tasks_done}/${e.tasks_count}`,
  ativo: !!e.active,
  ...stamps(e),
});

const outcomeSummary = (o: Row) => ({
  id: o.id,
  nome: o.name,
  horizonte: o.horizon,
  epico: { id: o.epic_id, nome: o.epic_name },
  status: o.status_name,
  responsavel: o.owner_name,
  solicitante: o.requester_name,
  indicador: o.indicator_name
    ? { nome: o.indicator_name, unidade: o.indicator_unit, atual: o.baseline_value, meta: o.target_value, resultado: o.current_value }
    : null,
  tarefas_concluidas: `${o.tasks_done}/${o.tasks_count}`,
  ice_score: o.ice_score,
  flag: o.flagged_at ? { desde: toLocalIso(o.flagged_at as string), motivo: o.flag_reason } : null,
  ativo: !!o.active,
  ...stamps(o),
});

const taskSummary = (t: Row) => ({
  id: t.id,
  titulo: t.title,
  status: t.status_name,
  prioridade: t.priority,
  responsavel: t.assignee_name,
  solicitante: t.requester_name,
  setor: t.sector_name,
  epico: t.epic_id && t.epic_name ? { id: t.epic_id, nome: t.epic_name } : null,
  outcome: t.outcome_id && t.outcome_name ? { id: t.outcome_id, nome: t.outcome_name } : null,
  tags: ((t.tags as { name: string }[] | undefined) ?? []).map((g) => g.name),
  conclusao_prevista: t.planned_end_date,
  atrasada: !!t.is_overdue,
  flag: t.flagged_at ? { desde: toLocalIso(t.flagged_at as string), motivo: t.flag_reason } : null,
  ...stamps(t),
});

// ---------------- Busca por semelhança (evitar duplicados) ----------------

const norm = (s: unknown) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
const STOP = new Set(['para', 'com', 'dos', 'das', 'uma', 'por', 'que', 'nos', 'nas', 'aos', 'mais', 'entre', 'sobre']);
const words = (s: string) => [...new Set(norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)))];

/** Pontua cada item pela proporção de palavras do texto buscado que aparecem nele (título pesa mais). */
function rank<T>(items: T[], query: string, title: (i: T) => unknown, body: (i: T) => unknown[]) {
  const q = words(query);
  if (!q.length) return [];
  return items
    .map((i) => {
      const t = norm(title(i));
      const b = norm(body(i).join(' '));
      const score = q.reduce((s, w) => s + (t.includes(w) ? 1 : b.includes(w) ? 0.5 : 0), 0) / q.length;
      return { i, score: Math.round(score * 100) / 100 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

// ---------------- Comentários e anexos ----------------

/** Tamanho máximo de cada arquivo anexado pelo conector. */
export const MCP_MAX_FILE_BYTES = 20 * 1024 * 1024;
const MCP_MAX_MB = MCP_MAX_FILE_BYTES / 1024 / 1024;
/** Tipos aceitos pelo conector (subconjunto dos tipos da web) e a assinatura do início do arquivo. */
const MCP_TYPES: Record<string, { magic: Buffer; label: string }> = {
  '.pdf': { magic: Buffer.from('%PDF-'), label: 'PDF' },
  '.docx': { magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), label: 'Word' },
  '.xlsx': { magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), label: 'Excel' },
  '.pptx': { magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), label: 'PowerPoint' },
};
/** base64 de MCP_MAX_FILE_BYTES, com folga para quebras de linha e prefixo "data:". */
const MAX_BASE64_CHARS = Math.ceil(MCP_MAX_FILE_BYTES / 3) * 4 + 200_000;

/** Limites do conector: tipos MCP_TYPES, até MCP_MAX_FILE_BYTES por arquivo e MAX_FILES por comentário. */
const validateMcpFiles: FilesValidator = (files, existing) => {
  if (existing + files.length > MAX_FILES) throw badRequest(`O comentário já tem ${existing} anexo(s); o máximo é ${MAX_FILES} por comentário.`);
  for (const f of files) {
    const type = MCP_TYPES[path.extname(f.originalname).toLowerCase()];
    if (!type) throw badRequest(`Formato não permitido: "${cleanFilename(f.originalname)}". Pelo conector, use .pdf, .docx, .xlsx ou .pptx.`);
    if (f.size === 0) throw badRequest('O arquivo está vazio.');
    if (f.size > MCP_MAX_FILE_BYTES) {
      throw badRequest(`O arquivo tem ${(f.size / 1024 / 1024).toFixed(1)} MB; o limite é ${MCP_MAX_MB} MB por arquivo.`);
    }
    if (!f.buffer.subarray(0, type.magic.length).equals(type.magic)) {
      throw badRequest(`O conteúdo não é um arquivo ${type.label} válido (confira o base64 e a extensão).`);
    }
  }
};

/** Decodifica o base64 recebido (aceita prefixo "data:...;base64," e quebras de linha), rejeitando lixo. */
function decodeBase64(value: string) {
  const clean = value.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw badRequest('conteudo_base64 inválido: envie o arquivo codificado em base64 padrão.');
  }
  return Buffer.from(clean, 'base64');
}

/** Arquivo recebido pelo conector, já validado quanto a nome, tipo MIME e base64. */
function mcpFile(nome: string, base64: string, mime: string): UploadedFile {
  const ext = path.extname(nome).toLowerCase();
  const expected = ALLOWED_TYPES[ext];
  if (MCP_TYPES[ext] && mime !== expected && mime !== 'application/octet-stream') {
    throw badRequest(`mime_type "${mime}" não confere com a extensão ${ext} (esperado: ${expected}).`);
  }
  const buffer = decodeBase64(base64);
  return { originalname: nome, size: buffer.length, buffer };
}

const KIND_OF: Record<'tarefa' | 'outcome', CommentKind> = { tarefa: 'task', outcome: 'outcome' };

const commentSummary = (c: ReturnType<typeof listComments>[number]) => ({
  id: c.id,
  autor: { id: c.author_id, nome: c.author_name },
  criado_em: toLocalIso(c.created_at),
  editado_em: c.edited ? toLocalIso(c.updated_at) : null,
  texto: c.body,
  anexos: c.attachments.map((a) => ({
    id: a.id,
    nome_arquivo: a.filename,
    mime_type: a.mime_type,
    tamanho_bytes: a.size,
    caminho_web: a.url,
  })),
});

// ---------------- Esquemas de entrada ----------------

const id = z.number().int().positive();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data no formato AAAA-MM-DD');
const text = (max = 5000) => z.string().max(max);
const ice = z.number().int().min(1).max(10);
const priority = z.enum(['baixa', 'media', 'alta', 'urgente']);

const horizon = z
  .enum(HORIZONS)
  .nullable()
  .optional()
  .describe('Horizonte (3 horizontes): H1 = negócio atual (core), H2 = expansão/emergente, H3 = novas apostas de futuro');

const epicFields = {
  horizon,
  description: text().nullable().optional().describe('Descrição'),
  okr: text(500).nullable().optional().describe('Objetivo/OKR relacionado (texto)'),
  owner_id: id.nullable().optional().describe('Responsável (id de pessoa, ver "contexto")'),
  status_id: id.optional().describe('Coluna do quadro (id de status, ver "contexto"). Vazio = status padrão'),
  start_date: date.nullable().optional(),
  end_date: date.nullable().optional(),
};

const outcomeFields = {
  horizon,
  description: text().nullable().optional(),
  owner_id: id.nullable().optional().describe('Responsável (id de pessoa)'),
  requester_id: id
    .nullable()
    .optional()
    .describe('Solicitante: quem pediu (id de pessoa ou solicitante). As tarefas do outcome herdam; ao trocar, acompanham as que não foram alteradas manualmente'),
  status_id: id.optional().describe('Coluna do quadro (id de status). Vazio = status padrão'),
  start_date: date.nullable().optional(),
  target_date: date.nullable().optional().describe('Data alvo'),
  indicator_name: text(200).nullable().optional().describe('Nome do indicador de negócio (ex.: "Tempo médio de atendimento")'),
  indicator_unit: text(40).nullable().optional().describe('Unidade (ex.: horas, %, R$)'),
  baseline_value: z.number().nullable().optional().describe('ATUAL: situação de hoje, antes da melhoria (ponto de partida)'),
  target_value: z.number().nullable().optional().describe('META: onde queremos chegar'),
  current_value: z.number().nullable().optional().describe('RESULTADO: valor alcançado na última medição (atualize a cada medição)'),
  ice_impact: ice.nullable().optional().describe('ICE: impacto (1–10)'),
  ice_confidence: ice.nullable().optional().describe('ICE: confiança (1–10)'),
  ice_ease: ice.nullable().optional().describe('ICE: facilidade (1–10)'),
  color: z.enum(OUTCOME_COLORS).optional().describe('Cor da tag do outcome. Vazio = automática'),
};

const taskFields = {
  description: text().nullable().optional(),
  notes: text().nullable().optional().describe('Observações'),
  outcome_id: id.nullable().optional().describe('Outcome ao qual a tarefa contribui (a tarefa herda o épico dele)'),
  epic_id: id.nullable().optional().describe('Épico, quando a tarefa não tem outcome'),
  status_id: id.optional().describe('Coluna do quadro (id de status). Vazio = status padrão'),
  priority: priority.optional().describe('Prioridade (padrão: media)'),
  estimated_hours: z.number().min(0).nullable().optional().describe('Tempo estimado, em horas'),
  planned_start_date: date.nullable().optional(),
  planned_end_date: date.nullable().optional().describe('Conclusão prevista (prazo)'),
  tags: z
    .array(z.string().min(1).max(40))
    .max(10)
    .optional()
    .describe('Nomes das tags (ex.: fornecedor "Kynera"). Substitui as tags atuais; tags novas são criadas. Prefira as existentes (ver "contexto")'),
};

/** Remove chaves não enviadas (undefined), para que só o informado seja alterado. */
const sent = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ---------------- Servidor ----------------

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const UPDATE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** Executa a ferramenta e transforma erros de validação/negócio em mensagens legíveis. */
function run(fn: () => unknown): CallToolResult {
  try {
    return ok(fn());
  } catch (err) {
    let message = 'Erro interno.';
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const field = first?.path.join('.');
      message = field ? `Campo "${field}": ${first.message}` : (first?.message ?? 'Dados inválidos.');
    } else if (err instanceof HttpError) {
      message = err.message;
    } else if (/(FOREIGN KEY|CHECK|NOT NULL) constraint failed/.test((err as Error)?.message ?? '')) {
      message = 'Referência inválida (confira os ids informados).';
    } else {
      console.error('[mcp]', err);
    }
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

function pickCurrent(db: DB, table: 'epics' | 'outcomes', itemId: number, fields: string[]) {
  const cur = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(itemId) as Row | undefined;
  if (!cur) throw notFound(table === 'epics' ? 'Épico' : 'Outcome');
  return Object.fromEntries(fields.map((f) => [f, cur[f]]));
}

export function buildMcpServer(db: DB, user: AuthUser) {
  const server = new McpServer({ name: 'gestao-de-melhorias', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  // ---------- Leitura ----------

  server.registerTool(
    'contexto',
    {
      title: 'Contexto do sistema',
      description:
        'Status (colunas do quadro), setores e pessoas da equipe, com ids. Chame antes de criar ou editar itens.',
      annotations: READ,
    },
    () =>
      run(() => ({
        voce_esta_agindo_como: { id: user.id, nome: user.name, perfil: user.role },
        status: db
          .prepare('SELECT id, name AS nome, is_default AS padrao, is_completion_status AS conclusao, is_cancel_status AS encerra_sem_entrega FROM statuses WHERE active = 1 ORDER BY position')
          .all(),
        setores: db.prepare('SELECT id, name AS nome FROM sectors WHERE active = 1 ORDER BY name').all(),
        pessoas: db
          .prepare("SELECT id, name AS nome, role AS perfil FROM users WHERE active = 1 AND role <> 'requester' ORDER BY name")
          .all(),
        solicitantes: db.prepare("SELECT id, name AS nome FROM users WHERE active = 1 AND role = 'requester' ORDER BY name").all(),
        prioridades: ['baixa', 'media', 'alta', 'urgente'],
        cores_de_outcome: OUTCOME_COLORS,
        tags: (listTags(db) as { name: string; tasks_count: number }[]).map((g) => ({ nome: g.name, tarefas: g.tasks_count })),
      })),
  );

  server.registerTool(
    'listar_epicos',
    {
      title: 'Listar épicos',
      description: 'Lista os épicos (fora da lixeira).',
      inputSchema: { incluir_inativos: z.boolean().optional(), horizonte: z.enum(HORIZONS).optional() },
      annotations: READ,
    },
    ({ incluir_inativos, horizonte }) =>
      run(() => listEpics(db, !!incluir_inativos).filter((e) => !horizonte || e.horizon === horizonte).map(epicSummary)),
  );

  server.registerTool(
    'listar_outcomes',
    {
      title: 'Listar outcomes',
      description: 'Lista os outcomes, opcionalmente de um épico.',
      inputSchema: {
        epic_id: id.optional().describe('Somente deste épico'),
        incluir_inativos: z.boolean().optional(),
        horizonte: z.enum(HORIZONS).optional(),
      },
      annotations: READ,
    },
    ({ epic_id, incluir_inativos, horizonte }) =>
      run(() =>
        listOutcomes(db, { epicId: epic_id, includeInactive: !!incluir_inativos })
          .filter((o) => !horizonte || o.horizon === horizonte)
          .map(outcomeSummary),
      ),
  );

  server.registerTool(
    'listar_tarefas',
    {
      title: 'Listar tarefas',
      description: 'Lista tarefas com filtros. Retorna no máximo "limite" itens (padrão 100).',
      inputSchema: {
        epic_id: id.optional(),
        outcome_id: id.optional(),
        status_id: id.optional(),
        responsavel_id: id.optional(),
        texto: z.string().max(200).optional().describe('Parte do título ou da descrição'),
        somente_com_flag: z.boolean().optional(),
        somente_atrasadas: z.boolean().optional(),
        tag: z.string().max(40).optional().describe('Somente tarefas com esta tag (nome)'),
        limite: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ,
    },
    (a) =>
      run(() => {
        const tagId = a.tag ? (db.prepare('SELECT id FROM tags WHERE name = ?').get(a.tag.trim()) as { id: number } | undefined)?.id : undefined;
        if (a.tag && !tagId) return { total: 0, exibidas: 0, tarefas: [], aviso: `Não existe a tag "${a.tag}".` };
        const all = listTasks(db, {
          tag_id: tagId,
          epic_id: a.epic_id,
          outcome_id: a.outcome_id,
          status_id: a.status_id,
          assignee_id: a.responsavel_id,
          q: a.texto,
          flagged: a.somente_com_flag,
          overdue: a.somente_atrasadas,
        });
        const limit = a.limite ?? 100;
        return { total: all.length, exibidas: Math.min(all.length, limit), tarefas: all.slice(0, limit).map(taskSummary) };
      }),
  );

  server.registerTool(
    'buscar',
    {
      title: 'Buscar itens parecidos',
      description:
        'Procura épicos, outcomes e tarefas parecidos com um texto (ignora acentos e maiúsculas), do mais parecido para o menos. Use antes de criar para evitar duplicados.',
      inputSchema: {
        texto: z.string().min(2).max(300),
        tipos: z.array(z.enum(['epico', 'outcome', 'tarefa'])).optional().describe('Padrão: todos'),
      },
      annotations: READ,
    },
    ({ texto, tipos }) =>
      run(() => {
        const want = (t: string) => !tipos?.length || tipos.includes(t as 'epico');
        const top = 10;
        return {
          epicos: want('epico')
            ? rank(listEpics(db, true), texto, (e) => e.name, (e) => [e.description, e.okr])
                .slice(0, top)
                .map((x) => ({ semelhanca: x.score, ...epicSummary(x.i) }))
            : undefined,
          outcomes: want('outcome')
            ? rank(listOutcomes(db, { includeInactive: true }), texto, (o) => o.name, (o) => [o.description, o.indicator_name])
                .slice(0, top)
                .map((x) => ({ semelhanca: x.score, ...outcomeSummary(x.i) }))
            : undefined,
          tarefas: want('tarefa')
            ? rank(listTasks(db, {}) as Row[], texto, (t) => t.title, (t) => [t.description, t.notes])
                .slice(0, top)
                .map((x) => ({ semelhanca: x.score, ...taskSummary(x.i) }))
            : undefined,
        };
      }),
  );

  server.registerTool(
    'detalhe',
    {
      title: 'Detalhe de um item',
      description:
        'Todos os campos de um épico, outcome ou tarefa (inclui histórico de status e de flags da tarefa), com criado_em e atualizado_em. Para o que mudou em um período, use "atividades".',
      inputSchema: { tipo: z.enum(['epico', 'outcome', 'tarefa']), id },
      annotations: READ,
    },
    ({ tipo, id: itemId }) =>
      run(() => {
        const item = (tipo === 'epico' ? getEpic(db, itemId) : tipo === 'outcome' ? getOutcome(db, itemId) : getTask(db, itemId)) as Row;
        return { ...stamps(item), ...item };
      }),
  );

  server.registerTool(
    'atividades',
    {
      title: 'Atividades (o que mudou)',
      description:
        'Log do que foi criado, editado, mudou de status, recebeu/perdeu flag, foi para a lixeira, restaurado ou excluído em épicos, outcomes e tarefas — pela web ou por este conector. É a forma de saber o que mudou em um período (ex.: resumo do dia). Ordem cronológica, com "de → para" de cada campo, quem fez, origem e um resumo com contagens. Sem parâmetros: hoje, de 00:00 até agora (horário de São Paulo).',
      inputSchema: {
        desde: z
          .string()
          .max(40)
          .optional()
          .describe('Início (AAAA-MM-DD ou AAAA-MM-DDTHH:MM). Sem fuso = horário de São Paulo. Padrão: hoje 00:00'),
        ate: z
          .string()
          .max(40)
          .optional()
          .describe('Fim, inclusivo (AAAA-MM-DD = o dia todo; AAAA-MM-DDTHH:MM = até o fim desse minuto). Padrão: agora'),
        entidade_tipo: z.enum(['epico', 'outcome', 'tarefa']).optional(),
        entidade_id: id.optional().describe('Somente este item (use com entidade_tipo)'),
        usuario_id: id.optional().describe('Somente ações desta pessoa (ver "contexto")'),
        origem: z.enum(['web', 'mcp', 'sistema', 'historico']).optional().describe('web = interface; mcp = este conector; sistema = rotinas automáticas; historico = carga inicial'),
        limite: z.number().int().min(1).max(1000).optional().describe('Máximo de eventos (padrão 200)'),
      },
      annotations: READ,
    },
    (a) => run(() => listActivity(db, sent(a))),
  );

  server.registerTool(
    'listar_comentarios',
    {
      title: 'Listar comentários',
      description:
        'Comentários de uma tarefa ou de um outcome, do mais antigo para o mais novo, com autor, data, texto e anexos (nome, tipo, tamanho).',
      inputSchema: { tipo: z.enum(['tarefa', 'outcome']), id: id.describe('Id da tarefa ou do outcome') },
      annotations: READ,
    },
    ({ tipo, id: itemId }) =>
      run(() => {
        const comentarios = listComments(db, KIND_OF[tipo], itemId, user).map(commentSummary);
        return { tipo, id: itemId, total: comentarios.length, comentarios };
      }),
  );

  // ---------- Escrita ----------

  server.registerTool(
    'comentar',
    {
      title: 'Comentar',
      description:
        'Cria um comentário em uma tarefa ou outcome, em nome do usuário dono do token. Aparece na aba de Comentários da web e no log de atividades. Antes, mostre o texto ao usuário e confirme.',
      inputSchema: {
        tipo: z.enum(['tarefa', 'outcome']),
        id: id.describe('Id da tarefa ou do outcome'),
        texto: z.string().trim().min(1).max(10_000).describe('Texto do comentário (markdown; links http/https ficam clicáveis)'),
      },
      annotations: CREATE,
    },
    ({ tipo, id: itemId, texto }) => run(() => commentSummary(createComment(db, KIND_OF[tipo], itemId, { body: texto }, [], user)!)),
  );

  server.registerTool(
    'anexar_arquivo',
    {
      title: 'Anexar arquivo',
      description: `Anexa um arquivo PDF, Word (.docx), Excel (.xlsx) ou PowerPoint (.pptx), de até ${MCP_MAX_MB} MB, a um comentário seu (informe comentario_id) ou direto a uma tarefa/outcome (informe id: vira um comentário só com o arquivo). Máximo de ${MAX_FILES} anexos por comentário. Antes, mostre ao usuário o nome, o tamanho e onde será anexado, e confirme.`,
      inputSchema: {
        tipo: z.enum(['tarefa', 'outcome']).describe('Tipo do item (ids de comentário são por tipo)'),
        id: id.optional().describe('Id da tarefa ou do outcome (anexar direto ao item)'),
        comentario_id: id.optional().describe('Id de um comentário seu (ver "listar_comentarios") para anexar a ele'),
        nome_arquivo: z.string().trim().min(1).max(150).describe('Nome do arquivo, com extensão (.pdf, .docx, .xlsx ou .pptx)'),
        conteudo_base64: z.string().min(1).max(MAX_BASE64_CHARS).describe('Conteúdo do arquivo em base64'),
        mime_type: z.string().trim().min(1).max(200).describe('Tipo MIME (ex.: application/pdf)'),
      },
      annotations: CREATE,
    },
    ({ tipo, id: itemId, comentario_id, nome_arquivo, conteudo_base64, mime_type }) =>
      run(() => {
        const kind = KIND_OF[tipo];
        if (!itemId && !comentario_id) throw badRequest('Informe comentario_id (anexar a um comentário) ou id (anexar direto ao item).');
        const file = mcpFile(nome_arquivo, conteudo_base64, mime_type);
        if (comentario_id) {
          const owner = commentItemId(db, kind, comentario_id);
          if (itemId && itemId !== owner) throw badRequest(`O comentário ${comentario_id} não pertence a este item (${tipo} ${itemId}).`);
          return commentSummary(addFilesToComment(db, kind, owner, comentario_id, [file], user, validateMcpFiles)!);
        }
        return commentSummary(createComment(db, kind, itemId!, { body: '' }, [file], user, validateMcpFiles)!);
      }),
  );

  server.registerTool(
    'criar_epico',
    {
      title: 'Criar épico',
      description: 'Cria um épico. Antes, busque duplicados e confirme com o usuário.',
      inputSchema: { name: text(200).min(1).describe('Nome do épico'), ...epicFields },
      annotations: CREATE,
    },
    (a) => run(() => epicSummary(createEpic(db, sent(a)))),
  );

  server.registerTool(
    'criar_outcome',
    {
      title: 'Criar outcome',
      description: 'Cria um outcome dentro de um épico. Antes, busque duplicados e confirme com o usuário.',
      inputSchema: { epic_id: id.describe('Épico ao qual o outcome pertence'), name: text(200).min(1).describe('Nome do outcome'), ...outcomeFields },
      annotations: CREATE,
    },
    (a) => run(() => outcomeSummary(createOutcome(db, sent(a)))),
  );

  server.registerTool(
    'criar_tarefa',
    {
      title: 'Criar tarefa',
      description: 'Cria uma tarefa. Antes, busque duplicados e confirme com o usuário.',
      inputSchema: {
        title: text(200).min(1).describe('Título da tarefa'),
        sector_id: id.describe('Setor (ver "contexto")'),
        requester_id: id.optional().describe('Quem pediu (id de pessoa ou solicitante). Vazio = herda o solicitante do outcome; obrigatório se não houver outcome ou se ele não tiver solicitante'),
        assignee_id: id.describe('Responsável pela execução (id de pessoa)'),
        ...taskFields,
      },
      annotations: CREATE,
    },
    (a) => run(() => taskSummary(createTask(db, sent(a), user.id) as Row)),
  );

  const EPIC_KEYS = ['name', 'description', 'okr', 'owner_id', 'status_id', 'start_date', 'end_date', 'active', 'horizon'];
  server.registerTool(
    'atualizar_epico',
    {
      title: 'Editar épico',
      description: 'Altera só os campos informados de um épico. Confirme com o usuário antes.',
      inputSchema: { id, name: text(200).min(1).optional(), ...epicFields, active: z.boolean().optional().describe('false = inativar') },
      annotations: UPDATE,
    },
    ({ id: itemId, ...changes }) =>
      run(() => epicSummary(updateEpic(db, itemId, { ...pickCurrent(db, 'epics', itemId, EPIC_KEYS), ...sent(changes) }))),
  );

  const OUTCOME_KEYS = [
    'epic_id', 'name', 'description', 'owner_id', 'requester_id', 'status_id', 'start_date', 'target_date', 'indicator_name', 'indicator_unit',
    'baseline_value', 'target_value', 'current_value', 'ice_impact', 'ice_confidence', 'ice_ease', 'active', 'horizon',
  ];
  server.registerTool(
    'atualizar_outcome',
    {
      title: 'Editar outcome',
      description:
        'Altera só os campos informados de um outcome (ex.: o resultado medido do indicador, status, épico). Confirme com o usuário antes.',
      inputSchema: {
        id,
        epic_id: id.optional().describe('Mover para outro épico (as tarefas acompanham)'),
        name: text(200).min(1).optional(),
        ...outcomeFields,
        active: z.boolean().optional().describe('false = inativar'),
      },
      annotations: UPDATE,
    },
    ({ id: itemId, ...changes }) =>
      run(() => outcomeSummary(updateOutcome(db, itemId, { ...pickCurrent(db, 'outcomes', itemId, OUTCOME_KEYS), ...sent(changes) }))),
  );

  server.registerTool(
    'atualizar_tarefa',
    {
      title: 'Editar tarefa',
      description:
        'Altera só os campos informados de uma tarefa. Mudar o status segue as regras do quadro (datas reais e histórico). Confirme com o usuário antes.',
      inputSchema: {
        id,
        title: text(200).min(1).optional(),
        sector_id: id.optional(),
        requester_id: id.optional(),
        assignee_id: id.optional(),
        ...taskFields,
      },
      annotations: UPDATE,
    },
    ({ id: itemId, ...changes }) => run(() => taskSummary(updateTask(db, itemId, sent(changes), user.id) as Row)),
  );

  server.registerTool(
    'flag',
    {
      title: 'Colocar ou retirar flag',
      description:
        'Flag = bloqueio: o item depende de algo externo (ex.: o negócio liberar um acesso). Colocar e retirar ficam no histórico. Confirme com o usuário antes.',
      inputSchema: {
        tipo: z.enum(['tarefa', 'outcome']),
        id,
        com_flag: z.boolean().describe('true = colocar a flag; false = retirar'),
        motivo: z.string().max(500).optional().describe('Ao colocar: o motivo do bloqueio. Ao retirar: como foi resolvido'),
      },
      annotations: UPDATE,
    },
    ({ tipo, id: itemId, com_flag, motivo }) =>
      run(() => {
        setFlag(db, tipo === 'tarefa' ? 'task' : 'outcome', itemId, { flagged: com_flag, note: motivo }, user.id, nowIso());
        return tipo === 'tarefa' ? taskSummary(getTask(db, itemId) as Row) : outcomeSummary(getOutcome(db, itemId));
      }),
  );

  return server;
}

/** Rota POST /mcp (Streamable HTTP, sem sessão). */
export function mcpHandler(db: DB) {
  return async (req: Request, res: Response) => {
    const user = userFromToken(db, req.headers.authorization);
    if (!user) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Token ausente, inválido ou revogado (Administração → Integrações).' },
        id: null,
      });
      return;
    }
    const server = buildMcpServer(db, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    // Log de atividades: o que for gravado aqui fica em nome do dono do token, origem "mcp".
    await runAsActor({ userId: user.id, origin: 'mcp' }, async () => {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  };
}

/** GET/DELETE /mcp: sem sessões neste servidor. */
export function mcpMethodNotAllowed(_req: Request, res: Response) {
  res.status(405).setHeader('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST.' }, id: null });
}
