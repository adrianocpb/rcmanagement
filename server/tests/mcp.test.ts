import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setup>>;
let http: Server;
let base: string;
let token: string;
let client: Client;

const users = async () => (await ctx.agent.get('/api/users/options').expect(200)).body as { id: number; name: string; role: string }[];

async function connect(t: string) {
  const c = new Client({ name: 'teste', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t}` } } }));
  return c;
}

/** Chama uma ferramenta e devolve o JSON da resposta (ou a mensagem de erro). */
async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content[0]?.text ?? '';
  return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
}

beforeEach(async () => {
  ctx = await setup();
  http = ctx.app.listen(0);
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const maria = (await users()).find((u) => u.name === 'Maria')!;
  token = (await ctx.agent.post('/api/integrations/tokens').send({ name: 'Claude PM', user_id: maria.id }).expect(201)).body.token;
  client = await connect(token);
});

afterEach(async () => {
  await client?.close();
  http.close();
});

describe('tokens de integração', () => {
  it('somente admin gerencia; não pode agir como solicitante; o token aparece só na criação', async () => {
    const carla = (await users()).find((u) => u.name === 'Carla')!;
    await ctx.userAgent.get('/api/integrations/tokens').expect(403);
    await ctx.agent.post('/api/integrations/tokens').send({ name: 'X', user_id: carla.id }).expect(400);
    const list = (await ctx.agent.get('/api/integrations/tokens').expect(200)).body as Record<string, unknown>[];
    expect(list[0].token).toBeUndefined();
    expect(list[0].token_hint).toBe(token.slice(-4));
  });

  it('sem token, com token inválido ou revogado: 401', async () => {
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401);
    await expect(connect('rcm_invalido')).rejects.toThrow();
    const id = ((await ctx.agent.get('/api/integrations/tokens').expect(200)).body as { id: number }[])[0].id;
    await ctx.agent.delete(`/api/integrations/tokens/${id}`).expect(204);
    await expect(connect(token)).rejects.toThrow();
  });
});

describe('conector MCP', () => {
  it('lista as ferramentas, marcando as que gravam', async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        'anexar_arquivo', 'atividades', 'atualizar_epico', 'atualizar_outcome', 'atualizar_tarefa', 'buscar', 'comentar', 'contexto',
        'criar_epico', 'criar_outcome', 'criar_tarefa', 'detalhe', 'flag', 'listar_comentarios', 'listar_epicos', 'listar_outcomes',
        'listar_tarefas',
      ].sort(),
    );
    expect(byName.buscar.annotations?.readOnlyHint).toBe(true);
    expect(byName.atividades.annotations?.readOnlyHint).toBe(true);
    expect(byName.criar_tarefa.annotations?.readOnlyHint).toBe(false);
    expect(byName.atualizar_outcome.annotations?.destructiveHint).toBe(true);
    expect(byName.listar_comentarios.annotations?.readOnlyHint).toBe(true);
    expect(byName.comentar.annotations?.readOnlyHint).toBe(false);
    expect(byName.anexar_arquivo.annotations?.readOnlyHint).toBe(false);
    expect(Object.keys(byName).some((n) => /exclu|apaga|remov/.test(n))).toBe(false);
  });

  it('contexto e busca de itens parecidos (sem acento/maiúscula)', async () => {
    const c = (await call('contexto')).data;
    expect(c.voce_esta_agindo_como.nome).toBe('Maria');
    expect(c.status.length).toBeGreaterThan(0);
    const b = (await call('buscar', { texto: 'tempo MEDIO de atendimento' })).data;
    expect(b.outcomes[0].nome).toBe('Reduzir tempo médio de atendimento');
    expect(b.outcomes[0].semelhanca).toBe(1);
  });

  it('cria épico → outcome → tarefa ligados; edita só o que foi informado; flag', async () => {
    const c = (await call('contexto')).data;
    const ana = c.pessoas.find((p: { nome: string }) => p.nome === 'Ana');
    const epic = (await call('criar_epico', { name: 'Atendimento digital', okr: 'O3 2026' })).data;
    const outcome = (
      await call('criar_outcome', {
        epic_id: epic.id,
        name: 'Reduzir filas no balcão',
        indicator_name: 'Tempo de espera',
        indicator_unit: 'min',
        baseline_value: 40,
        target_value: 10,
      })
    ).data;
    expect(outcome.epico.id).toBe(epic.id);
    const task = (
      await call('criar_tarefa', {
        title: 'Agendamento online',
        sector_id: c.setores[0].id,
        requester_id: ana.id,
        assignee_id: ana.id,
        outcome_id: outcome.id,
        priority: 'alta',
      })
    ).data;
    expect(task.epico.id).toBe(epic.id); // herdado do outcome
    const detail = (await call('detalhe', { tipo: 'tarefa', id: task.id })).data;
    expect(detail.history[0].changed_by_name).toBe('Maria'); // ação registrada em nome do dono do token

    const edited = (await call('atualizar_outcome', { id: outcome.id, current_value: 25 })).data;
    expect(edited.indicador).toMatchObject({ atual: 40, meta: 10, resultado: 25, nome: 'Tempo de espera' });
    expect(edited.nome).toBe('Reduzir filas no balcão');

    const done = c.status.find((s: { conclusao: number }) => s.conclusao);
    const moved = (await call('atualizar_tarefa', { id: task.id, status_id: done.id })).data;
    expect(moved.status).toBe(done.nome);
    expect(moved.prioridade).toBe('alta');

    const flagged = (await call('flag', { tipo: 'outcome', id: outcome.id, com_flag: true, motivo: 'Aguardando TI' })).data;
    expect(flagged.flag.motivo).toBe('Aguardando TI');

    const list = (await call('listar_tarefas', { outcome_id: outcome.id })).data;
    expect(list.total).toBe(1);
  });

  it('tags: cria tarefa com tag e lista por tag', async () => {
    const c = (await call('contexto')).data;
    expect(c.tags.some((g: { nome: string }) => g.nome === 'Kynera')).toBe(true);
    const ana = c.pessoas.find((p: { nome: string }) => p.nome === 'Ana');
    const t = (
      await call('criar_tarefa', { title: 'Integração Kynera', sector_id: c.setores[0].id, requester_id: ana.id, assignee_id: ana.id, tags: ['Kynera'] })
    ).data;
    expect(t.tags).toEqual(['Kynera']);
    const list = (await call('listar_tarefas', { tag: 'kynera' })).data;
    expect(list.tarefas.some((x: { id: number }) => x.id === t.id)).toBe(true);
    expect((await call('listar_tarefas', { tag: 'Inexistente' })).data.total).toBe(0);
    const edited = (await call('atualizar_tarefa', { id: t.id, tags: ['Kynera', 'Urgente cliente'] })).data;
    expect(edited.tags).toEqual(['Kynera', 'Urgente cliente']);
  });

  it('horizonte: cria e filtra por horizonte', async () => {
    const e = (await call('criar_epico', { name: 'Novas apostas', horizon: 'H3' })).data;
    expect(e.horizonte).toBe('H3');
    const o = (await call('criar_outcome', { epic_id: e.id, name: 'Piloto IA', horizon: 'H3' })).data;
    expect((await call('atualizar_outcome', { id: o.id, current_value: 1 })).data.horizonte).toBe('H3'); // mantém
    const list = (await call('listar_epicos', { horizonte: 'H3' })).data as { id: number }[];
    expect(list.map((x) => x.id)).toEqual([e.id]);
  });

  it('erros de validação voltam como mensagem legível', async () => {
    const r = await call('criar_outcome', { epic_id: 999999, name: 'X' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Épico inválido');
    const d = await call('detalhe', { tipo: 'epico', id: 999999 });
    expect(d.isError).toBe(true);
  });
});

describe('comentários e anexos pelo conector', () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1000, 1)]);
  const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(500, 2)]);
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const firstTask = async () => (await call('listar_tarefas', { limite: 1 })).data.tarefas[0] as { id: number };

  it('comenta em tarefa: aparece na web, conta em comments_count e entra nas atividades', async () => {
    const t = await firstTask();
    const before = (await ctx.agent.get(`/api/tasks/${t.id}`).expect(200)).body.comments_count as number;
    const c = (await call('comentar', { tipo: 'tarefa', id: t.id, texto: 'Revisado com o **negócio**.' })).data;
    expect(c).toMatchObject({ texto: 'Revisado com o **negócio**.', autor: { nome: 'Maria' }, anexos: [], editado_em: null });
    expect(c.criado_em).toMatch(/-03:00$/);

    const web = (await ctx.agent.get(`/api/tasks/${t.id}/comments`).expect(200)).body as { id: number; author_name: string }[];
    expect(web.find((x) => x.id === c.id)?.author_name).toBe('Maria');
    expect((await ctx.agent.get(`/api/tasks/${t.id}`).expect(200)).body.comments_count).toBe(before + 1);

    const log = (await call('atividades', { entidade_tipo: 'tarefa', entidade_id: t.id })).data;
    const ev = log.atividades.at(-1);
    expect(ev).toMatchObject({ acao: 'comentado', origem: 'mcp', usuario: { nome: 'Maria' } });
    expect(ev.campos_alterados.comentario.para).toBe('Revisado com o **negócio**.');

    const list = (await call('listar_comentarios', { tipo: 'tarefa', id: t.id })).data;
    expect(list.total).toBe(before + 1);
    expect(list.comentarios.at(-1).id).toBe(c.id);
  });

  it('comenta em outcome; épico não tem comentários', async () => {
    const o = (await call('listar_outcomes')).data[0];
    const c = (await call('comentar', { tipo: 'outcome', id: o.id, texto: 'Medição de novembro ok.' })).data;
    expect((await ctx.agent.get(`/api/outcomes/${o.id}/comments`).expect(200)).body.at(-1).id).toBe(c.id);
    expect((await call('comentar', { tipo: 'epico', id: 1, texto: 'x' })).isError).toBe(true);
    expect((await call('comentar', { tipo: 'tarefa', id: 999999, texto: 'x' })).text).toContain('não encontrad');
  });

  it('anexa arquivo a um comentário próprio e direto à tarefa; o arquivo baixa pela web', async () => {
    const t = await firstTask();
    const c = (await call('comentar', { tipo: 'tarefa', id: t.id, texto: 'Segue a proposta.' })).data;
    const a = (
      await call('anexar_arquivo', {
        tipo: 'tarefa',
        comentario_id: c.id,
        nome_arquivo: 'Proposta comercial.docx',
        conteudo_base64: docx.toString('base64'),
        mime_type: DOCX,
      })
    ).data;
    expect(a.id).toBe(c.id);
    expect(a.anexos).toEqual([expect.objectContaining({ nome_arquivo: 'Proposta comercial.docx', mime_type: DOCX, tamanho_bytes: docx.length })]);
    const file = await ctx.agent
      .get(a.anexos[0].caminho_web)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(Buffer.compare(file.body as Buffer, docx)).toBe(0);

    const direct = (
      await call('anexar_arquivo', {
        tipo: 'tarefa',
        id: t.id,
        nome_arquivo: 'contrato.pdf',
        conteudo_base64: `data:application/pdf;base64,${pdf.toString('base64')}`,
        mime_type: 'application/pdf',
      })
    ).data;
    expect(direct.texto).toBe('');
    expect(direct.anexos[0].nome_arquivo).toBe('contrato.pdf');

    const acoes = (await call('atividades', { entidade_tipo: 'tarefa', entidade_id: t.id })).data.atividades.map((x: { acao: string }) => x.acao);
    expect(acoes.slice(-3)).toEqual(['comentado', 'anexo_adicionado', 'anexo_adicionado']);
  });

  it('recusa tipo, conteúdo, mime, tamanho e comentário de outra pessoa', async () => {
    const t = await firstTask();
    const base = { tipo: 'tarefa', id: t.id, conteudo_base64: pdf.toString('base64'), mime_type: 'application/pdf' };
    expect((await call('anexar_arquivo', { ...base, nome_arquivo: 'foto.png', mime_type: 'image/png' })).text).toContain('Formato não permitido');
    expect((await call('anexar_arquivo', { ...base, nome_arquivo: 'a.pdf', conteudo_base64: docx.toString('base64') })).text).toContain('não é um arquivo PDF');
    expect((await call('anexar_arquivo', { ...base, nome_arquivo: 'a.pdf', conteudo_base64: '@@@' })).text).toContain('base64 inválido');
    expect((await call('anexar_arquivo', { ...base, nome_arquivo: 'a.pdf', mime_type: DOCX })).text).toContain('não confere');
    expect((await call('anexar_arquivo', { ...base, id: undefined, nome_arquivo: 'a.pdf' })).text).toContain('Informe comentario_id');
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(20 * 1024 * 1024)]);
    expect((await call('anexar_arquivo', { ...base, nome_arquivo: 'grande.pdf', conteudo_base64: big.toString('base64') })).text).toContain('limite é 20 MB');

    // Comentário do admin (pela web): Maria não pode anexar a ele.
    const adminComment = (await ctx.agent.post(`/api/tasks/${t.id}/comments`).field('body', 'Do admin').expect(201)).body as { id: number };
    const r = await call('anexar_arquivo', { tipo: 'tarefa', comentario_id: adminComment.id, nome_arquivo: 'a.pdf', conteudo_base64: pdf.toString('base64'), mime_type: 'application/pdf' });
    expect(r.text).toContain('Somente quem escreveu');
    // Comentário de outro item.
    const outro = (await call('listar_tarefas', { limite: 2 })).data.tarefas[1].id;
    const r2 = await call('anexar_arquivo', { ...base, id: outro, comentario_id: adminComment.id, nome_arquivo: 'a.pdf' });
    expect(r2.text).toContain('não pertence');
  });
});
