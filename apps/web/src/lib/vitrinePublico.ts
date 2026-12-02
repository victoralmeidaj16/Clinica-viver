import type { PublicoVitrine } from '@thats-life/core';

export type ServicoVitrineKey =
  | 'PSICOTERAPIA'
  | 'PSICOTERAPIA_CASAL'
  | 'AVALIACAO'
  | 'ORIENTACAO_PROFISSIONAL'
  | 'ORIENTACAO_PARENTAL';

export type ModalidadeVitrineKey =
  | 'SOCIAL'
  | 'PARTICULAR'
  | 'CASAL_SOCIAL'
  | 'CASAL_PARTICULAR'
  | 'FAMILIA_SOCIAL'
  | 'FAMILIA_PARTICULAR';

const ADULTOS = ['Mulher adulta', 'Homem adulto', 'Pessoa idosa'] as const;
const PUBLICOS_AVALIACAO = [...ADULTOS, 'Criança', 'Adolescente'] as const;
const PUBLICOS_INDIVIDUAIS = [...PUBLICOS_AVALIACAO, 'Outro'] as const;

const MODALIDADES_POR_SERVICO: Readonly<Record<ServicoVitrineKey, readonly ModalidadeVitrineKey[]>> = {
  PSICOTERAPIA: ['SOCIAL', 'PARTICULAR'],
  PSICOTERAPIA_CASAL: ['CASAL_SOCIAL', 'CASAL_PARTICULAR'],
  AVALIACAO: ['SOCIAL', 'PARTICULAR'],
  ORIENTACAO_PROFISSIONAL: ['SOCIAL', 'PARTICULAR'],
  ORIENTACAO_PARENTAL: ['SOCIAL', 'PARTICULAR', 'FAMILIA_SOCIAL', 'FAMILIA_PARTICULAR'],
};

const SERVICOS = new Set<ServicoVitrineKey>(Object.keys(MODALIDADES_POR_SERVICO) as ServicoVitrineKey[]);

export function opcoesPublicoVitrine(
  servicoKey: ServicoVitrineKey,
  modalidade: ModalidadeVitrineKey,
): readonly PublicoVitrine[] {
  if (servicoKey === 'AVALIACAO') return PUBLICOS_AVALIACAO;
  if (servicoKey === 'PSICOTERAPIA_CASAL') return ['Casal'];
  if (servicoKey === 'ORIENTACAO_PARENTAL') {
    return modalidade.startsWith('FAMILIA') ? ['Família'] : ADULTOS;
  }
  return PUBLICOS_INDIVIDUAIS;
}

function publicoBase(publico: string): string {
  const valor = publico.trim();
  if (valor === 'Infantil') return 'Criança';
  return /^outro:\s*\S/i.test(valor) ? 'Outro' : valor;
}

export function publicoVitrinePermitido(
  servicoKey: string | undefined,
  modalidade: string | undefined,
  publico: string | undefined,
): boolean {
  if (!publico || publico.trim() === 'Outro') return false;
  return opcoesPublicoDoPedido(servicoKey, modalidade).includes(publicoBase(publico) as PublicoVitrine);
}

export function opcoesPublicoDoPedido(
  servicoKey: string | undefined,
  modalidade: string | undefined,
): readonly PublicoVitrine[] {
  if (!servicoKey || !modalidade || !SERVICOS.has(servicoKey as ServicoVitrineKey)) return [];
  const servico = servicoKey as ServicoVitrineKey;
  if (!MODALIDADES_POR_SERVICO[servico].includes(modalidade as ModalidadeVitrineKey)) return [];
  return opcoesPublicoVitrine(servico, modalidade as ModalidadeVitrineKey);
}

export function ajustarPublicoVitrineAtual(
  servicoKey: ServicoVitrineKey,
  modalidade: ModalidadeVitrineKey,
  atual: string,
): string {
  const opcoes = opcoesPublicoVitrine(servicoKey, modalidade);
  if (opcoes.includes(publicoBase(atual) as PublicoVitrine)) return atual === 'Infantil' ? 'Criança' : atual;
  return opcoes.length === 1 ? opcoes[0] : '';
}
