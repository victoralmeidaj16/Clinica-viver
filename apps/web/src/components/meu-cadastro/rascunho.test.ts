import { expect, it } from 'vitest';
import { mudancasNoRascunho, rascunhoDe } from './rascunho';

it('salvar a minibio deixa de fora escolhas que a clínica pode ter atualizado em outra sessão', () => {
  const original = rascunhoDe({
    id: 'psi', nomeCompleto: 'Profissional fictício', status: 'APROVADO', crp: '00/00000',
    whatsapp: '', modalidadeAtendimento: 'PRESENCIAL', posGraduacaoViverMais: 'Curso de teste',
    publicoAlvo: ['Grupo'], servicosPrestados: ['Orientação Parental'], temposAtendimento: [90],
  }, [{ nome: 'Curso de teste', ativo: true, servicos: ['Orientação Parental'], publicos: ['Grupo'],
    tempos: [90], formatos: [], duracaoVariavel: false }]);
  const mudancas = mudancasNoRascunho(original, { ...original, publicoAlvo: [...original.publicoAlvo], minibio: 'Biografia de teste' });
  expect(mudancas).toEqual({ minibio: 'Biografia de teste' });
});
