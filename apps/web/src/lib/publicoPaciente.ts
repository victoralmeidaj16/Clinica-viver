import { normalizarPublicoAlvo } from '@thats-life/core/src/viverMaisAudience';
import { normalizeGender } from './gender';
import { idadeEmAnos } from './responsavelFinanceiro';

interface DadosDoPaciente {
  paraQuemE?: string;
  genero?: string;
  idade?: string;
  dataNascimento?: string;
}

function faixaEtaria(dados: DadosDoPaciente, agora: Date) {
  const anos = idadeEmAnos(dados.dataNascimento, agora)
    ?? (dados.idade && /^\d{1,3}$/.test(dados.idade) ? Number(dados.idade) : undefined);
  if (anos === undefined) return undefined;
  if (anos < 12) return 'crianca';
  if (anos < 18) return 'adolescente';
  if (anos >= 60) return 'idoso';
  return 'adulto';
}

const FAIXAS_POR_PUBLICO: Readonly<Record<string, string>> = {
  homem: 'adulto', mulher: 'adulto', crianca: 'crianca', adolescente: 'adolescente', idoso: 'idoso',
};

export function erroDadosDoPublico(dados: DadosDoPaciente, agora = new Date()): string | undefined {
  const publico = normalizarPublicoAlvo(dados.paraQuemE ?? '');
  const faixa = faixaEtaria(dados, agora);
  if (faixa && FAIXAS_POR_PUBLICO[publico] && FAIXAS_POR_PUBLICO[publico] !== faixa) {
    return 'Confira a idade de quem será atendido e a opção marcada em “Para quem é o atendimento?”.';
  }
  const genero = normalizeGender(dados.genero);
  if ((publico === 'homem' && genero === 'FEMININO') || (publico === 'mulher' && genero === 'MASCULINO')) {
    return 'Confira o gênero de quem será atendido e a opção marcada em “Para quem é o atendimento?”.';
  }
}

/** Interpreta “Individual” nos pedidos antigos sem alterar a resposta original. */
export function publicoDoPedido(dados: DadosDoPaciente, agora = new Date()): string | undefined {
  if (normalizarPublicoAlvo(dados.paraQuemE ?? '') !== 'individual') return dados.paraQuemE;
  const faixa = faixaEtaria(dados, agora);
  if (faixa === 'crianca') return 'Criança';
  if (faixa === 'adolescente') return 'Adolescente';
  if (faixa === 'idoso') return 'Pessoa idosa';
  const genero = normalizeGender(dados.genero);
  if (genero === 'FEMININO') return 'Mulher adulta';
  if (genero === 'MASCULINO') return 'Homem adulto';
  return 'Individual';
}
