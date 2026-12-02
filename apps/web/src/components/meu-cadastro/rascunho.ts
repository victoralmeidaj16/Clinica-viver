import { opcoesAtendimentoDaPos, type CursoPos } from '@/components/forms/opcoesPsicologo';
import { formatBrazilPhone } from '@/lib/brazilPhone';
import type { SituacaoAcademica } from '@/lib/vinculoAcademico';

export interface Cadastro {
  id: string;
  nomeCompleto: string;
  nomeSocial?: string;
  crp: string;
  whatsapp: string;
  email?: string;
  fotoUrl?: string;
  estadoUf?: string;
  cidade?: string;
  logradouro?: string;
  bairro?: string;
  cidadeUf?: string;
  genero?: string;
  generoOutro?: string;
  especialidade?: string;
  modalidadeAtendimento?: string;
  atendimentoPreferencia?: 'PARTICULAR' | 'SOCIAL' | 'AMBOS';
  minibio?: string;
  status: 'EM_ANALISE' | 'APROVADO' | 'RECUSADO';
  turnosDisponiveis?: string[];
  modalidadesAtendidas?: string[];
  servicosHabilitados?: string[];
  servicosPrestados?: string[];
  temposAtendimento?: number[];
  publicoAlvo?: string[];
  publicoAlvoOutro?: string;
  especificarNecessidades?: boolean;
  necessidadesAtendidas?: string[];
  necessidadesOutro?: string;
  limitePacientesAtivos?: number;
  pacientesAtivosCount?: number;
  exibirNaVitrine?: boolean;
  motivoDesativacao?: string;
  turmaViverMais?: string;
  posGraduacaoViverMais?: string;
  segundaPosGraduacao?: string;
  segundaTurmaViverMais?: string;
  situacaoAcademica?: SituacaoAcademica;
  avisoSaidaTurma?: { textoPsicologo: string };
  solicitacaoAlteracaoGestao?: {
    turmaViverMais?: string;
    posGraduacaoViverMais?: string;
    segundaPosGraduacao?: string;
    segundaTurmaViverMais?: string;
    servicosPrestados?: string[];
    limitePacientesAtivos?: number;
    justificativa?: string;
    solicitadoEm: string;
    status: 'PENDENTE' | 'APROVADO' | 'RECUSADO';
    respondidoEm?: string;
    motivoRecusa?: string;
  };
  versaoTermos?: string;
  aceitouTermosEm?: string;
  aceiteTermoAdesao?: { versao: string; aceitoEm: string };
  criadoEm?: string;
}

export type Rascunho = {
  nomeCompleto: string;
  crp: string;
  email: string;
  nomeSocial: string;
  fotoUrl: string;
  whatsapp: string;
  estadoUf: string;
  cidade: string;
  logradouro: string;
  bairro: string;
  especialidade: string;
  minibio: string;
  modalidadeAtendimento: string;
  atendimentoPreferencia: 'PARTICULAR' | 'SOCIAL' | 'AMBOS';
  turnosDisponiveis: string[];
  temposAtendimento: number[];
  publicoAlvo: string[];
  publicoAlvoOutro: string;
  especificarNecessidades: boolean;
  necessidadesAtendidas: string[];
};

export function rascunhoDe(c: Cadastro, catalogo: readonly CursoPos[]): Rascunho {
  const opcoesDaPos = opcoesAtendimentoDaPos(c.posGraduacaoViverMais, c.segundaPosGraduacao, catalogo);
  const temposPermitidos = opcoesDaPos?.tempos;
  const publicosPermitidos = opcoesDaPos?.publico;
  return {
    nomeCompleto: c.nomeCompleto,
    crp: c.crp,
    email: c.email ?? '',
    nomeSocial: c.nomeSocial ?? '',
    fotoUrl: c.fotoUrl ?? '',
    whatsapp: formatBrazilPhone(c.whatsapp) || c.whatsapp,
    estadoUf: c.estadoUf ?? '',
    cidade: c.cidade ?? '',
    logradouro: c.logradouro ?? '',
    bairro: c.bairro ?? '',
    especialidade: c.especialidade ?? '',
    minibio: c.minibio ?? '',
    modalidadeAtendimento: c.modalidadeAtendimento ?? 'AMBOS',
    atendimentoPreferencia: c.atendimentoPreferencia ?? 'AMBOS',
    turnosDisponiveis: [...(c.turnosDisponiveis ?? [])],
    temposAtendimento: (c.temposAtendimento ?? []).filter((tempo) => !temposPermitidos || temposPermitidos.includes(tempo)),
    publicoAlvo: (c.publicoAlvo ?? []).filter((publico) => !publicosPermitidos || publicosPermitidos.includes(publico)),
    publicoAlvoOutro: c.publicoAlvoOutro ?? '',
    especificarNecessidades: Boolean(
      c.especificarNecessidades || c.necessidadesAtendidas?.length || c.necessidadesOutro
    ),
    necessidadesAtendidas: Array.from(new Set([
      ...(c.necessidadesAtendidas ?? []),
      ...(c.necessidadesOutro ? ['Outros'] : []),
    ])),
  };
}

// Enviar só as edições preserva alterações feitas pela gestão enquanto o formulário estava aberto.
export function mudancasNoRascunho(original: Rascunho, atual: Rascunho): Record<string, unknown> {
  const mudancas: Record<string, unknown> = {};
  for (const campo of Object.keys(atual) as (keyof Rascunho)[]) {
    const antes = original[campo];
    const depois = atual[campo];
    if (antes === depois || (Array.isArray(antes) && Array.isArray(depois)
      && antes.length === depois.length && antes.every((valor, i) => valor === depois[i]))) continue;
    mudancas[campo] = depois;
  }
  if ('estadoUf' in mudancas || 'cidade' in mudancas) Object.assign(mudancas, { estadoUf: atual.estadoUf, cidade: atual.cidade });
  if ('logradouro' in mudancas || 'bairro' in mudancas) Object.assign(mudancas, { logradouro: atual.logradouro, bairro: atual.bairro });
  if ('necessidadesAtendidas' in mudancas || 'especificarNecessidades' in mudancas) mudancas.necessidadesOutro = null;
  return mudancas;
}
