import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { areaRelatorio } from '@/lib/relatorios/areas';
import { TabelaRelatorio } from './TabelaRelatorio';

describe('prévia do relatório na tela', () => {
  it('soma o valor sem as cobranças canceladas e avisa a exclusão', () => {
    const linhas = [
      { vencimento: '2026-12-03T16:40:00.000Z', paciente: 'Paciente fictício', profissional: 'Psicólogo fictício', situacao: 'Paga', pagador: 'Paciente', valor: 130, recebido: 130, referencia: 'cob-1' },
      { vencimento: '2026-12-05T15:50:00.000Z', paciente: 'Paciente fictício', profissional: 'Psicólogo fictício', situacao: 'Cancelada', pagador: 'Paciente', valor: 130, recebido: 0, referencia: 'cob-2' },
    ];
    const html = renderToStaticMarkup(<TabelaRelatorio area={areaRelatorio('financeiro')!} linhas={linhas} />);
    expect(html).toMatch(/Valor: R\$\s130,00/);
    expect(html).not.toMatch(/R\$\s260,00/);
    expect(html).toContain('sem 1 cancelada');
    expect(html).toContain('Cancelada');
  });
});
