import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listActivity, periodBoundary } from '../src/modules/activity.js';
import { setup } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setup>>;
let http: Server;
let client: Client;

type Ev = { tipo: string; id: number; titulo: string; acao: string; origem: string; campos_alterados: Record<string, { de: unknown; para: unknown }> | null; usuario: { nome: string } | null; contexto: Record<string, string> | null; quando: string };

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  if (r.isError) throw new Error(r.content[0].text);
  return JSON.parse(r.content[0].text);
}
/** Atividades de hoje, sem a carga inicial do seed. */
const today = async (args: Record<string, unknown> = {}) =>
  ((await call('atividades', args)).atividades as Ev[]).filter((e) => e.origem !== 'historico');

const newTask = async (extra: Record<string, unknown> = {}) =>
  (await ctx.agent.post('/api/tasks').send({ title: 'Tarefa web', sector_id: 1, requester_id: 2, assignee_id: 3, ...extra }).expect(201)).body;

beforeEach(async () => {
  ctx = await setup();
  http = ctx.app.listen(0);
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const users = (await ctx.agent.get('/api/users/options').expect(200)).body as { id: number; name: string }[];
  const maria = users.find((u) => u.name === 'Maria')!;
  const token = (await ctx.agent.post('/api/integrations/tokens').send({ name: 'PM', user_id: maria.id }).expect(201)).body.token;
  client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
});

afterEach(async () => {
  await client?.close();
  http.close();
});

describe('log de atividades', () => {
  it('criação pela web e troca de status pelo MCP aparecem em "atividades" de hoje, com origem e de → para', async () => {
    const a = await newTask({ title: 'Criada na web' });
    const b = await newTask({ title: 'Status pelo MCP' });
    const statuses = (await ctx.agent.get('/api/statuses').expect(200)).body as { id: number; name: string }[];
    const target = statuses.find((s) => s.id !== b.status_id)!;
    await call('atualizar_tarefa', { id: b.id, status_id: target.id });

    const evs = await today();
    const created = evs.find((e) => e.tipo === 'tarefa' && e.id === a.id && e.acao === 'criado')!;
    expect(created.origem).toBe('web');
    expect(created.usuario?.nome).toBe('Administrador');
    expect(created.campos_alterados?.titulo).toEqual({ de: null, para: 'Criada na web' });
    const moved = evs.find((e) => e.id === b.id && e.acao === 'status_alterado')!;
    expect(moved.origem).toBe('mcp');
    expect(moved.usuario?.nome).toBe('Maria');
    expect(moved.campos_alterados?.status).toEqual({ de: b.status_name, para: target.name });

    const r = await call('atividades');
    expect(r.resumo.por_acao.criado).toBeGreaterThanOrEqual(2);
    expect(r.resumo.por_entidade.tarefa).toBeGreaterThanOrEqual(3);
    expect(r.periodo.fuso).toBe('America/Sao_Paulo');
  });

  it('editar só o prazo gera "editado" só com conclusao_prevista; reenviar os mesmos valores não gera evento', async () => {
    const t = await newTask({ planned_end_date: '2026-12-01' });
    await ctx.agent.put(`/api/tasks/${t.id}`).send({ planned_end_date: '2026-12-15' }).expect(200);
    await ctx.agent.put(`/api/tasks/${t.id}`).send({ planned_end_date: '2026-12-15', title: t.title }).expect(200); // nada muda
    const evs = (await today({ entidade_tipo: 'tarefa', entidade_id: t.id })).filter((e) => e.acao !== 'criado');
    expect(evs).toHaveLength(1);
    expect(evs[0].acao).toBe('editado');
    expect(evs[0].campos_alterados).toEqual({ conclusao_prevista: { de: '2026-12-01', para: '2026-12-15' } });

    // MCP reenvia todos os campos do épico: sem mudança, sem evento.
    const e = (await ctx.agent.post('/api/epics').send({ name: 'Épico Log' }).expect(201)).body;
    await call('atualizar_epico', { id: e.id, name: 'Épico Log' });
    expect((await today({ entidade_tipo: 'epico', entidade_id: e.id })).map((x) => x.acao)).toEqual(['criado']);
  });

  it('renomear mantém o título da época nos eventos antigos; indicador do outcome com nomes legíveis', async () => {
    const e = (await ctx.agent.post('/api/epics').send({ name: 'Épico A' }).expect(201)).body;
    const o = (await ctx.agent.post('/api/outcomes').send({ name: 'Nome antigo', epic_id: e.id, baseline_value: 40, target_value: 10 }).expect(201)).body;
    await call('atualizar_outcome', { id: o.id, name: 'Nome novo', current_value: 25 });
    const evs = await today({ entidade_tipo: 'outcome', entidade_id: o.id });
    expect(evs.map((x) => [x.acao, x.titulo])).toEqual([
      ['criado', 'Nome antigo'],
      ['editado', 'Nome novo'],
    ]);
    expect(evs[0].contexto).toEqual({ epico: 'Épico A' });
    expect(evs[1].campos_alterados).toEqual({ nome: { de: 'Nome antigo', para: 'Nome novo' }, indicador_resultado: { de: null, para: 25 } });
  });

  it('flag, lixeira, restauração, exclusão definitiva e troca de coluna no quadro', async () => {
    const t = await newTask({ title: 'Ciclo completo' });
    await ctx.agent.put(`/api/tasks/${t.id}/flag`).send({ flagged: true, note: 'Aguardando acesso' }).expect(200);
    await ctx.agent.put(`/api/tasks/${t.id}/flag`).send({ flagged: false, note: 'Liberado' }).expect(200);
    await ctx.agent.delete(`/api/tasks/${t.id}`).expect(204);
    await ctx.agent.post(`/api/tasks/${t.id}/restore`).expect(200);
    await ctx.agent.delete(`/api/tasks/${t.id}`).expect(204);
    await ctx.agent.delete(`/api/tasks/trash/${t.id}`).expect(204);
    const evs = await today({ entidade_tipo: 'tarefa', entidade_id: t.id });
    expect(evs.map((e) => e.acao)).toEqual(['criado', 'flag_adicionada', 'flag_removida', 'movido_lixeira', 'restaurado', 'movido_lixeira', 'excluido']);
    expect(evs[1].campos_alterados).toEqual({ motivo: { de: null, para: 'Aguardando acesso' } });
    expect(evs[2].campos_alterados).toEqual({ motivo: { de: 'Aguardando acesso', para: null }, observacao: { de: null, para: 'Liberado' } });
    expect(evs.at(-1)!.titulo).toBe('Ciclo completo'); // legível mesmo após a exclusão

    const e = (await ctx.agent.post('/api/epics').send({ name: 'Épico quadro' }).expect(201)).body;
    const statuses = (await ctx.agent.get('/api/statuses').expect(200)).body as { id: number }[];
    await ctx.agent.patch(`/api/epics/${e.id}/position`).send({ status_id: e.status_id, before_id: null }).expect(200); // mesma coluna
    const other = statuses.find((s) => s.id !== e.status_id)!;
    await ctx.agent.patch(`/api/epics/${e.id}/position`).send({ status_id: other.id, before_id: null }).expect(200);
    await ctx.agent.delete(`/api/epics/${e.id}`).expect(204);
    expect((await today({ entidade_tipo: 'epico', entidade_id: e.id })).map((x) => x.acao)).toEqual(['criado', 'status_alterado', 'movido_lixeira']);

    // filtros por origem e usuário
    expect((await today({ origem: 'mcp' })).length).toBe(0);
    const admin = (await ctx.agent.get('/api/auth/me').expect(200)).body;
    expect((await today({ usuario_id: admin.id })).every((x) => x.usuario?.nome === admin.name)).toBe(true);
  });

  it('carga inicial: histórico de status e flags do seed vira atividade "historico"', async () => {
    const r = listActivity(ctx.db, { desde: '2000-01-01', origem: 'historico', limite: 1000 });
    expect(r.resumo.por_acao.criado).toBeGreaterThan(0);
    expect(r.resumo.por_acao.status_alterado).toBeGreaterThan(0);
    expect(r.resumo.por_entidade.epico).toBeGreaterThan(0);
    const st = r.atividades.find((a) => a.acao === 'status_alterado')!;
    expect(st.campos_alterados.status.de).toBeTruthy();
  });

  it('listagens e detalhe trazem criado_em e atualizado_em no horário de São Paulo', async () => {
    const list = await call('listar_tarefas', { limite: 1 });
    expect(list.tarefas[0].criado_em).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-03:00$/);
    expect(list.tarefas[0].atualizado_em).toBeTruthy();
    expect((await call('listar_epicos'))[0].atualizado_em).toBeTruthy();
    expect((await call('listar_outcomes'))[0].criado_em).toBeTruthy();
    expect((await call('detalhe', { tipo: 'tarefa', id: list.tarefas[0].id })).atualizado_em).toBeTruthy();
  });
});

describe('período no fuso de São Paulo', () => {
  it('limites sem fuso são horário de São Paulo; "ate" é inclusivo na precisão informada', () => {
    expect(periodBoundary('2026-11-16T00:00', false)).toBe('2026-11-16T03:00:00.000Z');
    expect(periodBoundary('2026-11-16T23:59', true)).toBe('2026-11-17T03:00:00.000Z');
    expect(periodBoundary('2026-11-16', true)).toBe('2026-11-17T03:00:00.000Z');
    expect(periodBoundary('2026-11-16T12:00:00Z', false)).toBe('2026-11-16T12:00:00.000Z');
  });

  it('atividades(desde 16/11 00:00, ate 16/11 23:59) pega só o dia 16 local', () => {
    const ins = ctx.db.prepare(
      "INSERT INTO activity_log (occurred_at, entity_type, entity_id, entity_title, action, origin) VALUES (?, 'tarefa', 1, ?, 'editado', 'web')",
    );
    ins.run('2026-11-16T02:30:00.000Z', 'dia 15, 23:30 local');
    ins.run('2026-11-16T03:00:00.000Z', 'dia 16, 00:00 local');
    ins.run('2026-11-17T02:59:30.000Z', 'dia 16, 23:59 local');
    ins.run('2026-11-17T03:00:00.000Z', 'dia 17, 00:00 local');
    const r = listActivity(ctx.db, { desde: '2026-11-16T00:00', ate: '2026-11-16T23:59' });
    expect(r.atividades.map((a) => a.titulo)).toEqual(['dia 16, 00:00 local', 'dia 16, 23:59 local']);
    expect(r.atividades[0].quando).toBe('2026-11-16T00:00:00-03:00');
    expect(r.periodo).toMatchObject({ desde: '2026-11-16T00:00:00-03:00', ate: '2026-11-16T23:59:59-03:00' });
  });
});
