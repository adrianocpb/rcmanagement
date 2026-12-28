import { beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  ctx = await setup();
});

const newOutcome = async (extra: Record<string, unknown> = {}) =>
  (await ctx.agent.post('/api/outcomes').send({ name: 'O', epic_id: 1, ...extra }).expect(201)).body;
const newTask = async (extra: Record<string, unknown> = {}) =>
  (await ctx.agent.post('/api/tasks').send({ title: 'T', sector_id: 1, assignee_id: 1, ...extra }).expect(201)).body;
const requesterOf = async (id: number) => (await ctx.agent.get(`/api/tasks/${id}`).expect(200)).body.requester_id;
const put = (id: number, extra: Record<string, unknown>) =>
  ctx.agent.put(`/api/outcomes/${id}`).send({ name: 'O', epic_id: 1, ...extra });

describe('solicitante do outcome', () => {
  it('grava, devolve o nome, mantém se não enviado, limpa se vazio e recusa inválido', async () => {
    const o = await newOutcome({ requester_id: 2 });
    expect(o.requester_id).toBe(2);
    expect(o.requester_name).toBeTruthy();
    expect((await put(o.id, {}).expect(200)).body.requester_id).toBe(2);
    expect((await put(o.id, { requester_id: '' }).expect(200)).body.requester_id).toBeNull();
    await put(o.id, { requester_id: 9999 }).expect(400);
  });

  it('a tarefa herda, aceita outro e continua exigindo quando não há de quem herdar', async () => {
    const o = await newOutcome({ requester_id: 2 });
    expect((await newTask({ outcome_id: o.id })).requester_id).toBe(2);
    expect((await newTask({ outcome_id: o.id, requester_id: 3 })).requester_id).toBe(3);
    const semSolicitante = await newOutcome();
    const base = { title: 'T', sector_id: 1, assignee_id: 1 };
    await ctx.agent.post('/api/tasks').send(base).expect(400);
    await ctx.agent.post('/api/tasks').send({ ...base, outcome_id: semSolicitante.id }).expect(400);
  });

  it('trocar no outcome acompanha as herdadas, preserva as manuais e registra no log', async () => {
    const o = await newOutcome({ requester_id: 2 });
    const inherited = await newTask({ outcome_id: o.id });
    const manual = await newTask({ outcome_id: o.id });
    await ctx.agent.put(`/api/tasks/${manual.id}`).send({ requester_id: 3 }).expect(200);
    await put(o.id, { requester_id: 4 }).expect(200);
    expect(await requesterOf(inherited.id)).toBe(4);
    expect(await requesterOf(manual.id)).toBe(3);
    const log = (await ctx.agent.get(`/api/activity?entidade_tipo=tarefa&entidade_id=${inherited.id}`).expect(200)).body;
    expect(JSON.stringify(log)).toContain('"solicitante":{"de"');
    await put(o.id, { requester_id: '' }).expect(200); // limpar não mexe nas tarefas
    expect(await requesterOf(inherited.id)).toBe(4);
  });

  it('preencher um outcome que estava sem solicitante não altera as tarefas existentes', async () => {
    const o = await newOutcome();
    const t = await newTask({ outcome_id: o.id, requester_id: 3 });
    await put(o.id, { requester_id: 2 }).expect(200);
    expect(await requesterOf(t.id)).toBe(3);
  });

  it('mudar a tarefa de outcome troca só o solicitante herdado', async () => {
    const a = await newOutcome({ requester_id: 2 });
    const b = await newOutcome({ requester_id: 4 });
    const inherited = await newTask({ outcome_id: a.id });
    const manual = await newTask({ outcome_id: a.id, requester_id: 3 });
    for (const t of [inherited, manual]) await ctx.agent.put(`/api/tasks/${t.id}`).send({ outcome_id: b.id }).expect(200);
    expect(await requesterOf(inherited.id)).toBe(4);
    expect(await requesterOf(manual.id)).toBe(3);
  });

  it('solicitação aprovada como outcome leva quem pediu', async () => {
    const r = (
      await ctx.userAgent.post('/api/requests').field({ title: 'Pedido', description: 'd', benefit: 'b', success_indicator: 's' }).expect(201)
    ).body;
    const conv = await ctx.agent.post(`/api/requests/${r.id}/convert`).send({ type: 'outcome', data: { name: 'Pedido', epic_id: 1 } }).expect(201);
    const o = (await ctx.agent.get(`/api/outcomes/${conv.body.created.id}`).expect(200)).body;
    expect(o.requester_name).toBe('Maria');
  });
});
