import type { AvisoDoCatalogo, CampoDoAviso } from './catalogo';

const protocolo: CampoDoAviso = { nome: 'protocolo', descricao: 'Protocolo da solicitação', exemplo: 'VM-2026-0042' };
const profissional: CampoDoAviso = { nome: 'nome_profissional', descricao: 'Nome do psicólogo', exemplo: 'Carla Souza' };
const motivo: CampoDoAviso = { nome: 'motivo_oferta', descricao: 'Como a solicitação chegou ao psicólogo', exemplo: 'Você foi selecionado no Rodízio' };
export const INTRODUCAO_OFERTA_RODIZIO = 'Você foi selecionado pelo sistema no Rodízio Inteligente de Atendimentos da clínica com base no seu perfil, turno e modalidades.';
const introducao: CampoDoAviso = { nome: 'introducao_oferta', descricao: 'Explicação sobre a escolha na vitrine ou pelo rodízio', exemplo: INTRODUCAO_OFERTA_RODIZIO };

type Definicao = Pick<AvisoDoCatalogo, 'titulo' | 'evento' | 'destinatario' | 'campos' | 'modeloPadrao'> & {
  email: NonNullable<AvisoDoCatalogo['email']>;
};

export const MODELOS_EMAIL = {
  email_recebimento_paciente: {
    titulo: 'E-mail de solicitação recebida',
    evento: 'O paciente envia a solicitação de atendimento.',
    destinatario: 'paciente',
    campos: [
      { nome: 'nome_paciente', descricao: 'Nome do paciente', exemplo: 'Ana Lima' },
      protocolo,
      { nome: 'servico', descricao: 'Serviço solicitado', exemplo: 'Psicoterapia Individual' },
    ],
    modeloPadrao: 'Recebemos com sucesso a sua solicitação de agendamento na Clínica Viver Mais Psicologia.',
    email: {
      assuntoPadrao: 'Solicitação de Agendamento Recebida ({{protocolo}}) — Viver Mais Psicologia',
      camposAssunto: ['protocolo'],
      complemento: 'O protocolo, os dados da solicitação e as orientações de atendimento aparecem abaixo deste texto.',
      canalEm: 'Solicitação recebida',
    },
  },
  email_alocacao_psicologo: {
    titulo: 'E-mail de solicitação oferecida',
    evento: 'Uma solicitação de atendimento é oferecida ao psicólogo.',
    destinatario: 'psicologo',
    campos: [profissional, protocolo, motivo, introducao],
    modeloPadrao: '{{introducao_oferta}}',
    email: {
      assuntoPadrao: '[Novo Paciente] {{motivo_oferta}} ({{protocolo}}) — Viver Mais Psicologia',
      camposAssunto: ['protocolo', 'motivo_oferta'],
      complemento: 'O prazo, os dados da solicitação e os botões para aceitar ou recusar aparecem abaixo deste texto.',
      canalEm: 'Solicitação oferecida ao psicólogo',
    },
  },
  email_cadastro_psicologo_recebido: {
    titulo: 'E-mail de cadastro profissional recebido',
    evento: 'O psicólogo envia o cadastro para análise.',
    destinatario: 'psicologo',
    campos: [profissional],
    modeloPadrao: 'Seja bem-vindo(a) à Viver Mais Psicologia.\nRecebemos seu cadastro profissional e seu perfil já está sendo analisado pela nossa gestão.\n\nNenhuma ação é necessária neste momento.',
    email: {
      assuntoPadrao: 'Recebemos seu cadastro — Viver Mais Psicologia',
      camposAssunto: [],
    },
  },
  email_cadastro_psicologo_aprovado: {
    titulo: 'E-mail de cadastro profissional aprovado',
    evento: 'A Gestão aprova o cadastro do psicólogo ou reenvia o convite.',
    destinatario: 'psicologo',
    campos: [profissional],
    modeloPadrao: 'Seu cadastro profissional foi aprovado pela Viver Mais Psicologia.',
    email: {
      assuntoPadrao: 'Cadastro aprovado — acesse o portal Viver Mais',
      camposAssunto: [],
      complemento: 'O link de acesso, as orientações de segurança e o comprovante, quando disponível, são inseridos automaticamente.',
    },
  },
} as const satisfies Record<string, Definicao>;

export type FinalidadeEmailEditavel = keyof typeof MODELOS_EMAIL;

export const CATALOGO_EMAIL: readonly AvisoDoCatalogo[] = Object.entries(MODELOS_EMAIL).map(([finalidade, modelo]) => ({
  ...modelo,
  finalidade: finalidade as FinalidadeEmailEditavel,
  essencial: true,
  camposObrigatorios: [],
  canais: ['email'],
  canalPadrao: 'email',
  reenviavel: false,
}));
