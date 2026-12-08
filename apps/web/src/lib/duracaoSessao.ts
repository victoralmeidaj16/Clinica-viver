/** Durações que podem constar na grade de disponibilidade. */
export const DURACOES_SESSAO = [50, 90] as const;

export const DURACAO_VARIAVEL_MIN = 15;
export const DURACAO_VARIAVEL_MAX = 240;

export interface RegrasDuracaoSessao {
  duracoesFixas: readonly number[];
  permiteVariavel: boolean;
}

const INDIVIDUAL: RegrasDuracaoSessao = { duracoesFixas: [50], permiteVariavel: false };

export function duracaoPermitida(duracao: number, duracoesFixas: readonly number[], permiteVariavel: boolean): boolean {
  return duracoesFixas.includes(duracao) || (permiteVariavel && Number.isInteger(duracao)
    && duracao >= DURACAO_VARIAVEL_MIN && duracao <= DURACAO_VARIAVEL_MAX);
}

/** Ajusta somente o rascunho; a grade publicada muda quando o profissional salva. */
export function duracaoDoRascunho(duracao: number, duracoesFixas: readonly number[], permiteVariavel: boolean): number {
  return duracaoPermitida(duracao, duracoesFixas, permiteVariavel) ? duracao : (duracoesFixas[0] ?? 50);
}

function normalizar(valor: string): string {
  return valor.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
}

/**
 * Especificação final, §§ 2.04, 6.05 e 14: a pós-graduação define as durações
 * permitidas e a modalidade/público escolhe entre elas. Individual usa 50 min;
 * casal/família pode usar 1h30. A duração variável só existe quando o curso
 * válido a autoriza **e** a modalidade é Avaliação.
 *
 * `permissoesEfetivas` ausente (não calculada) mantém a regra anterior pela
 * modalidade; `null` (nenhum vínculo válido) não autoriza duração variável.
 */
export function regrasDuracaoSessao(cadastro: {
  temposAtendimento?: readonly number[];
  servicosPrestados?: readonly string[];
  servicosHabilitados?: readonly string[];
  publicoAlvo?: readonly string[];
  permissoesEfetivas?: { duracaoVariavel?: boolean } | null;
} | undefined): RegrasDuracaoSessao {
  const servicos = [...(cadastro?.servicosPrestados ?? []), ...(cadastro?.servicosHabilitados ?? [])]
    .map(normalizar);
  const publicos = (cadastro?.publicoAlvo ?? []).map(normalizar);
  const avaliacao = servicos.some((servico) => servico.includes('avaliacao'));
  const cursoAutorizaVariavel = cadastro?.permissoesEfetivas === undefined
    ? true
    : cadastro.permissoesEfetivas?.duracaoVariavel === true;
  const variavel = avaliacao && cursoAutorizaVariavel;
  const temposConfigurados = cadastro?.temposAtendimento?.filter((tempo): tempo is number => tempo === 50 || tempo === 90);
  if (temposConfigurados?.length) {
    return { duracoesFixas: Array.from(new Set(temposConfigurados)), permiteVariavel: variavel };
  }
  if (avaliacao) return { duracoesFixas: DURACOES_SESSAO, permiteVariavel: variavel };

  const casalOuFamilia = publicos.some((publico) => publico.includes('casal') || publico.includes('casai') || publico.includes('familia'));
  return casalOuFamilia ? { duracoesFixas: DURACOES_SESSAO, permiteVariavel: false } : INDIVIDUAL;
}

/** Avaliação aceita 50 min e 1h30; o tempo livre só quando as regras do profissional permitem. */
export function duracaoDeAvaliacaoPermitida(duracao: number, regras: RegrasDuracaoSessao): boolean {
  return duracaoPermitida(duracao, DURACOES_SESSAO, regras.permiteVariavel);
}
