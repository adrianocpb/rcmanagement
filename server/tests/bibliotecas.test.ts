import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/verificar-bibliotecas.mjs', import.meta.url));

const relatorio = (...itens: [pacote: string, severity: string][]) => ({
  vulnerabilities: Object.fromEntries(
    itens.map(([name, severity]) => [
      name,
      { via: [{ name, severity, title: 'Falha', url: `https://github.com/advisories/GHSA-${name}` }, 'outro-pacote'] },
    ]),
  ),
});

function rodar(producao: unknown, completo: unknown = producao, excecoes: unknown = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-audit-'));
  const args = Object.entries({ producao, completo, excecoes }).flatMap(([nome, dados]) => {
    const arquivo = path.join(dir, `${nome}.json`);
    fs.writeFileSync(arquivo, JSON.stringify(dados));
    return [`--${nome}`, arquivo];
  });
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { codigo: r.status, saida: r.stdout };
}
const excecao = (dados: object = {}) => [
  { alerta: 'GHSA-lib', pacote: 'lib', justificativa: 'Trecho não usado.', prazo: '2999-12-31', ...dados },
];

describe('bibliotecas vulneráveis', () => {
  it('bloqueia crítica e alta em produção', () => {
    expect(rodar(relatorio(['lib', 'critical'])).codigo).toBe(1);
    expect(rodar(relatorio(['lib', 'high'])).codigo).toBe(1);
  });

  it('só alerta para moderada ou para biblioteca de desenvolvimento', () => {
    const r = rodar(relatorio(['lib', 'moderate']), relatorio(['lib', 'moderate'], ['ferramenta', 'critical']));
    expect(r.codigo).toBe(0);
    expect(r.saida).toContain('ferramenta: gravidade crítica, só desenvolvimento');
  });

  it('aceita exceção com justificativa e prazo, e volta a bloquear quando vence', () => {
    const alta = relatorio(['lib', 'high']);
    expect(rodar(alta, alta, excecao()).codigo).toBe(0);
    const vencida = rodar(alta, alta, excecao({ prazo: '2020-01-01' }));
    expect(vencida.codigo).toBe(1);
    expect(vencida.saida).toContain('A exceção venceu em 2020-01-01');
    expect(rodar(alta, alta, excecao({ alerta: 'GHSA-outro' })).codigo).toBe(1);
  });

  it('recusa exceção sem justificativa ou com prazo inválido', () => {
    const alta = relatorio(['lib', 'high']);
    for (const ruim of [{ justificativa: ' ' }, { prazo: undefined }, { prazo: '2999-02-31' }, { prazo: 'nunca' }]) {
      expect(rodar(alta, alta, excecao(ruim)).codigo).toBe(1);
    }
  });

  it('bloqueia se o npm audit não puder ser consultado', () => {
    expect(rodar({ message: 'registro fora do ar' }).codigo).toBe(1);
  });
});
