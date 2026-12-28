export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(`/api${url}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : undefined,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/auth/')) window.dispatchEvent(new Event('auth:expired'));
    throw new ApiError(res.status, data.error ?? `Erro ${res.status}`);
  }
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  put: <T>(url: string, body?: unknown) => request<T>('PUT', url, body ?? {}),
  patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body ?? {}),
  del: <T>(url: string) => request<T>('DELETE', url),
  /** Envio multipart (formulário com arquivos). */
  upload: <T>(method: 'POST' | 'PUT', url: string, form: FormData) => request<T>(method, url, form),
};

/** Monta query string ignorando valores vazios. */
export function qs(params: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

// ---------- Tipos ----------

/** admin: tudo · user (equipe): sem administração e sem exclusão · requester: só solicitações. */
export type Role = 'admin' | 'user' | 'requester';
export type Priority = 'baixa' | 'media' | 'alta' | 'urgente';
export type DeadlineState =
  | 'sem_prazo'
  | 'no_prazo'
  | 'atrasada'
  | 'concluida_no_prazo'
  | 'concluida_com_atraso'
  | 'concluida'
  | 'cancelada';

export interface User {
  id: number;
  name: string;
  email: string;
  role: Role;
  sector_id: number | null;
  active?: number;
  created_at?: string;
}
export interface UserOption {
  id: number;
  name: string;
  role: Role;
  active: number;
}
export interface Sector {
  id: number;
  name: string;
  active: number;
}
export interface Status {
  id: number;
  name: string;
  color: string;
  position: number;
  is_default: number;
  is_start_status: number;
  is_completion_status: number;
  /** Tarefas abertas neste status contam no WIP. */
  counts_in_wip: number;
  /** Encerra sem entrega (ex.: Cancelado): fora de atrasos, WIP, Aging e entregas. */
  is_cancel_status: number;
  active: number;
}
/** Modelo dos 3 horizontes (opcional em épicos e outcomes). */
export type Horizon = 'H1' | 'H2' | 'H3';
export interface Epic {
  id: number;
  name: string;
  description: string | null;
  okr: string | null;
  horizon: Horizon | null;
  owner_id: number | null;
  owner_name: string | null;
  /** Coluna do quadro (mesmos status das tarefas). */
  status_id: number;
  status_name: string;
  status_color: string;
  is_completed: number;
  is_canceled: number;
  board_position: number | null;
  start_date: string | null;
  end_date: string | null;
  active: number;
  outcomes_count: number;
  tasks_count: number;
  tasks_done: number;
  comments_count: number;
  /** Data de criação (instante UTC), preenchida automaticamente. */
  created_at: string;
  /** Apenas no detalhe (GET /epics/:id). */
  origin_request?: OriginRequest | null;
}
export interface Outcome {
  id: number;
  epic_id: number;
  horizon: Horizon | null;
  epic_name: string;
  name: string;
  description: string | null;
  owner_id: number | null;
  owner_name: string | null;
  /** Quem pediu; as tarefas do outcome herdam. */
  requester_id: number | null;
  requester_name: string | null;
  /** Coluna do quadro (mesmos status das tarefas). */
  status_id: number;
  status_name: string;
  status_color: string;
  is_completed: number;
  is_canceled: number;
  board_position: number | null;
  start_date: string | null;
  target_date: string | null;
  indicator_name: string | null;
  indicator_unit: string | null;
  baseline_value: number | null;
  target_value: number | null;
  current_value: number | null;
  ice_impact: number | null;
  ice_confidence: number | null;
  ice_ease: number | null;
  /** Calculado pelo servidor: impacto × confiança × facilidade (nulo se faltar algum fator). */
  ice_score: number | null;
  active: number;
  /** Chave da paleta OUTCOME_COLOR (client/src/lib/format.ts). */
  color: string | null;
  tasks_count: number;
  tasks_done: number;
  comments_count: number;
  /** Data de criação (instante UTC), preenchida automaticamente. */
  created_at: string;
  /** Apenas no detalhe (GET /outcomes/:id). */
  origin_request?: OriginRequest | null;
  flag_events?: FlagEvent[];
  /** Flag (marcador de bloqueio): preenchido enquanto o item está com flag. */
  flagged_at: string | null;
  flag_reason: string | null;
  flagged_by_name: string | null;
}
export interface Task {
  id: number;
  title: string;
  description: string | null;
  notes: string | null;
  sector_id: number;
  sector_name: string;
  requester_id: number;
  requester_name: string;
  assignee_id: number;
  assignee_name: string;
  epic_id: number | null;
  epic_name: string | null;
  outcome_id: number | null;
  outcome_name: string | null;
  /** Cor do outcome (chave da paleta OUTCOME_COLOR). */
  outcome_color: string | null;
  status_id: number;
  status_name: string;
  status_color: string;
  priority: Priority;
  estimated_hours: number | null;
  /** Ordem manual dentro da coluna do quadro (menor = mais acima). */
  board_position: number | null;
  comments_count: number;
  planned_start_date: string | null;
  planned_end_date: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  is_completed: boolean;
  is_overdue: boolean;
  is_canceled: boolean;
  deadline_state: DeadlineState;
  /** Flag (marcador de bloqueio): preenchido enquanto o item está com flag. */
  flagged_at: string | null;
  flag_reason: string | null;
  flagged_by_name: string | null;
  tags: Tag[];
}
/** Tag livre de tarefa (ex.: fornecedor). `color` é uma chave da paleta OUTCOME_COLOR. */
export interface Tag {
  id: number;
  name: string;
  color: string | null;
}
export interface TagWithCount extends Tag {
  tasks_count: number;
  created_at: string;
}
export interface HistoryEntry {
  id: number;
  changed_at: string;
  from_status_id: number | null;
  to_status_id: number;
  from_status_name: string | null;
  to_status_name: string;
  to_status_color: string;
  changed_by_name: string | null;
}
export interface FlagEvent {
  id: number;
  action: 'add' | 'remove';
  note: string | null;
  created_at: string;
  user_name: string | null;
}
export interface TaskDetail extends Task {
  history: HistoryEntry[];
  flag_events: FlagEvent[];
  origin_request?: OriginRequest | null;
}

export interface Stats {
  count: number;
  avg: number | null;
  median: number | null;
}
export interface DashboardData {
  period: { from: string; to: string; granularity: 'week' | 'month'; days: number };
  cycle_time: Stats;
  lead_time: Stats;
  throughput: { count: number; per_week: number };
  created: { count: number };
  wip: { count: number; started: number };
  overdue: { count: number };
  series: { bucket: string; created: number; completed: number; cycle_avg: number | null; cycle_median: number | null }[];
  status_distribution: { status_id: number; name: string; color: string; position: number; count: number }[];
  aging: { key: string; label: string; count: number }[];
  /** Tempo médio (dias) por tarefa em cada status, para passagens encerradas no período. */
  time_in_status: { status_id: number; name: string; color: string; tasks: number; avg_days: number | null; median_days: number | null }[];
  /** Nomes dos status que contam no WIP. */
  wip_statuses: string[];
  /** Tarefas por tag (com os filtros): abertas agora e concluídas no período. */
  by_tag: { tag_id: number; name: string; color: string | null; open: number; completed: number }[];
  /** Tempo com flag (bloqueio): períodos que tocam o intervalo; flag ativa conta até agora. */
  flag_time: { periods: number; tasks: number; avg_hours: number | null; median_hours: number | null; active: number };
}

/** Dashboard na visão "Outcomes" (GET /dashboard/outcomes). */
export interface OutcomeDashboardData {
  period: { from: string; to: string };
  total: number;
  open: number;
  completed: number;
  created: number;
  overdue: number;
  flagged_now: number;
  indicator: { avg_progress_open: number | null; open_measured: number; open_without_indicator: number; reached: number; measured: number };
  status_distribution: { status_id: number; name: string; color: string; position: number; count: number }[];
  progress: {
    id: number;
    name: string;
    color: string | null;
    epic_name: string;
    progress: number;
    indicator_name: string | null;
    unit: string | null;
    baseline: number | null;
    current: number | null;
    target: number | null;
  }[];
  deliveries: { id: number; name: string; color: string | null; done: number; open: number }[];
  /** Sem os cancelados; `overdue` faz parte de `open`. requester_id nulo = sem solicitante. */
  by_requester: { requester_id: number | null; name: string | null; completed: number; open: number; overdue: number }[];
  flag_time: DashboardData['flag_time'];
}

// ---------- Solicitações de melhoria ----------

export type RequestStatus = 'aguardando' | 'info' | 'aprovada' | 'recusada';
export type ConvertType = 'task' | 'outcome' | 'epic';

export interface Attachment {
  id: number;
  filename: string;
  mime_type: string;
  size: number;
  url: string;
}
/** Andamento do item gerado pela aprovação. */
export interface ConvertedProgress {
  type: ConvertType;
  id: number;
  removed: boolean;
  title?: string;
  // tarefa, outcome e épico
  status_name?: string;
  status_color?: string;
  // tarefa
  assignee_name?: string;
  planned_end_date?: string | null;
  deadline_state?: DeadlineState;
  // outcome / épico
  tasks_count?: number;
  tasks_done?: number;
}
export interface ImprovementRequest {
  id: number;
  title: string;
  description: string;
  benefit: string;
  success_indicator: string | null;
  link: string | null;
  sector_id: number | null;
  sector_name: string | null;
  requester_id: number;
  requester_name: string;
  status: RequestStatus;
  decision_note: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  converted_type: ConvertType | null;
  converted_id: number | null;
  attachments_count: number;
  created_at: string;
  updated_at: string;
  converted: ConvertedProgress | null;
}
export interface ImprovementRequestDetail extends ImprovementRequest {
  attachments: Attachment[];
  can_edit: boolean;
}
/** Solicitação que originou uma tarefa, outcome ou épico. */
export interface OriginRequest {
  id: number;
  title: string;
  benefit: string;
  success_indicator: string | null;
  link: string | null;
  requester_name: string;
  created_at: string;
  attachments: Attachment[];
}

// ---------- Comentários das tarefas ----------

export interface TaskComment {
  id: number;
  task_id: number;
  author_id: number;
  author_name: string;
  body: string;
  created_at: string;
  updated_at: string;
  edited: boolean;
  can_edit: boolean;
  can_delete: boolean;
  attachments: Attachment[];
}
