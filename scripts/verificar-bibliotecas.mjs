/*
 * Bibliotecas vulneráveis (npm audit).
 *  - Crítica ou alta em biblioteca de produção: bloqueia, salvo exceção registrada e no prazo.
 *  - As demais (moderada, baixa ou só de desenvolvimento): apenas alerta.
 *
 * Exceções em seguranca/excecoes-npm-audit.json, uma por alerta e pacote:
 *   { "alerta": "GHSA-xxxx-xxxx-xxxx", "pacote": "nome", "justificativa": "por quê", "prazo": "AAAA-MM-DD" }
 * O prazo vale até o fim do dia (horário de São Paulo); depois disso o alerta volta a bloquear.
 *
 * Os testes passam relatórios prontos: --producao <arquivo> --completo <arquivo> --excecoes <arquivo>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: opcoes } = parseArgs({
  options: { producao: { type: 'string' }, completo: { type: 'string' }, excecoes: { type: 'string' } },
});
const arquivoExcecoes = opcoes.excecoes ?? fileURLToPath(new URL('../seguranca/excecoes-npm-audit.json', import.meta.url));

const gravidade = { critical: 'crítica', high: 'alta', moderate: 'moderada', low: 'baixa', info: 'informativa' };
const erro = (msg) => console.log(`::error::${msg}`);
const alerta = (msg) => console.log(`::warning::${msg}`);

/** Lista os alertas do relatório, um por pacote e aviso de segurança. */
function alertas(arquivo, argumentos) {
  const texto = arquivo
    ? fs.readFileSync(arquivo, 'utf8')
    : spawnSync('npm', ['audit', '--json', '--package-lock-only', ...argumentos], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout;
  let relatorio;
  try {
    relatorio = JSON.parse(texto);
  } catch {
    relatorio = null;
  }
  // Sem relatório não dá para afirmar que está tudo bem: bloqueia.
  if (!relatorio?.vulnerabilities) {
    erro(`Não foi possível consultar o npm audit. ${relatorio?.message ?? relatorio?.error?.summary ?? ''}`.trim());
    process.exit(1);
  }
  const lista = new Map();
  for (const v of Object.values(relatorio.vulnerabilities)) {
    for (const via of v.via) {
      if (typeof via === 'string') continue; // depende de outro pacote, que já está na lista
      const id = via.url?.split('/').pop() ?? String(via.source);
      lista.set(`${id} ${via.name}`, { id, pacote: via.name, gravidade: via.severity, titulo: via.title, url: via.url });
    }
  }
  return lista;
}

/** Lê as exceções; registro incompleto é erro, não exceção. */
function lerExcecoes() {
  const mapa = new Map();
  let validas = true;
  for (const e of JSON.parse(fs.readFileSync(arquivoExcecoes, 'utf8'))) {
    const data = new Date(`${e.prazo}T00:00:00Z`);
    const prazoOk =
      /^\d{4}-\d{2}-\d{2}$/.test(e.prazo ?? '') && !Number.isNaN(data.getTime()) && data.toISOString().startsWith(e.prazo);
    if (!e.alerta || !e.pacote || !e.justificativa?.trim() || !prazoOk) {
      erro(`Exceção incompleta (precisa de alerta, pacote, justificativa e prazo AAAA-MM-DD): ${JSON.stringify(e)}`);
      validas = false;
      continue;
    }
    mapa.set(`${e.alerta} ${e.pacote}`, e);
  }
  return { mapa, validas };
}

const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const { mapa: excecoes, validas } = lerExcecoes();
const producao = alertas(opcoes.producao, ['--omit=dev']);
const todos = alertas(opcoes.completo, []);
let bloqueios = validas ? 0 : 1;

for (const [chave, a] of new Map([...todos, ...producao])) {
  const emProducao = producao.has(chave);
  const texto = `${a.pacote}: gravidade ${gravidade[a.gravidade] ?? a.gravidade}, ${emProducao ? 'produção' : 'só desenvolvimento'}. ${a.titulo} (${a.url})`;
  if (!emProducao || !['critical', 'high'].includes(a.gravidade)) {
    alerta(texto);
    continue;
  }
  const e = excecoes.get(chave);
  if (e && e.prazo >= hoje) {
    alerta(`${texto} Exceção até ${e.prazo}: ${e.justificativa}`);
  } else {
    erro(`${texto}${e ? ` A exceção venceu em ${e.prazo}.` : ''}`);
    bloqueios++;
  }
}
for (const [chave, e] of excecoes) {
  if (!producao.has(chave)) alerta(`A exceção ${e.alerta} (${e.pacote}) não é mais necessária: remova-a.`);
}

if (bloqueios) {
  console.log('Bloqueado. Atualize a biblioteca (npm audit fix) ou registre uma exceção com justificativa e prazo.');
  process.exit(1);
}
console.log(todos.size ? 'Nenhum alerta bloqueia a publicação.' : 'Nenhuma vulnerabilidade conhecida.');
