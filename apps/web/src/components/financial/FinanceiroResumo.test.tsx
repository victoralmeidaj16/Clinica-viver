import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FinanceiroIndicadores, type ResumoFinanceiro } from './FinanceiroResumo';

const resumo: ResumoFinanceiro = {
  atendimentos: 1, liquidados: 1, vencidos: 0, faturadoCents: 13000, recebidoCents: 13000,
  emAbertoCents: 0, vencidoCents: 0, inadimplencia: 0, creditoPsicologosCents: 9100,
  receitaClinicaCents: 3900, provisionadoConvenioCents: 0,
  taxasPagamentoCents: 449, receitaClinicaLiquidaCents: 3451,
};

describe('indicadores do Financeiro & Repasses', () => {
  it('mostra a taxa de pagamento absorvida pela clínica e a receita líquida (§ 9.04)', () => {
    const html = renderToStaticMarkup(<FinanceiroIndicadores resumo={resumo} />);
    expect(html).toContain('Taxas de pagamento');
    expect(html).toMatch(/R\$\s4,49/);
    expect(html).toContain('Receita líquida');
    expect(html).toMatch(/R\$\s34,51/);
  });
});
