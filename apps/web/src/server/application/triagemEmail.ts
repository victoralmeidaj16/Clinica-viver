import { rotuloTurnoPreferencia } from '@/lib/turnos';
import { prazoDaOferta, rotuloPrazo } from '@/lib/prazoOferta';
import { responsavelDoPrimeiroContato } from '@/lib/responsavelFinanceiro';
import 'server-only';

import type { CadastroPsicologoRecord, TriagemPacienteRecord } from './persistence';
import { gerarTokenConfirmacao } from '@/server/viverMaisConfirmToken';
import { usaEmail } from '@/lib/avisos/catalogo';
import { registrarEnvioDeAviso, type SituacaoEnvioAviso } from '@/server/communication/avisosEnviosRepository';
import { INTRODUCAO_OFERTA_RODIZIO, MODELOS_EMAIL } from '@/lib/avisos/catalogoEmail';
import { canalDoAviso, modeloDeEmailVigente } from './modelosAvisos';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/**
 * O canal de cada aviso é decisão da Gestão (12.01): com "somente WhatsApp",
 * o e-mail não sai. Todo resultado entra no registro de envios (12.04), sem
 * guardar o conteúdo — o reenvio de e-mail não passa pela tela de envios.
 */
async function comCanalERegistro(
  finalidade: 'recebimento_paciente' | 'alocacao_psicologo',
  chave: string,
  destino: string | undefined,
  referencia: string,
  modelo: () => Promise<EdicaoEmail & { versao: number }>,
  enviar: (edicao: EdicaoEmail) => Promise<ResultadoEmailTriagem>
): Promise<ResultadoEmailTriagem> {
  const canal = await canalDoAviso(finalidade).catch(() => null);
  if (canal && !usaEmail(canal)) return { situacao: 'canal_desligado' };
  const edicao = await modelo();
  const resultado = await enviar(edicao);
  await registrarEnvioDeAviso({
    finalidade, chaveDedupe: chave, canal: 'email',
    destinatarioTipo: finalidade === 'recebimento_paciente' ? 'paciente' : 'psicologo',
    destino, referencia, situacao: resultado.situacao as SituacaoEnvioAviso, modeloVersao: edicao.versao,
  });
  return resultado;
}

export type TipoAlocacaoLead = 'ESCOLHA_DIRETA' | 'RODIZIO';

type SituacaoEmail =
  | 'enviada'
  | 'destinatario_invalido'
  | 'provedor_desconfigurado'
  | 'falha'
  /** A Gestão escolheu só WhatsApp para este aviso (12.01). */
  | 'canal_desligado';

export interface ResultadoEmailTriagem {
  situacao: SituacaoEmail;
}

type EdicaoEmail = { assunto?: string; texto?: string };

interface ConteudoEmail {
  subject: string;
  text: string;
  html: string;
}

function normalizarEmail(value: string | undefined): string | undefined {
  const email = value?.trim().toLocaleLowerCase('pt-BR');
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

function escaparHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] as string);
}

function configuracaoEmail() {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.PSYCHOLOGIST_EMAIL_FROM?.trim()
    || process.env.RESEND_FROM?.trim()
    || process.env.EMAIL_FROM?.trim()
    || 'Viver Mais Psicologia <atendimento@clinicavivermais.cloud>';
  if (!apiKey || !from) return null;
  return {
    apiKey,
    from,
    replyTo: process.env.PSYCHOLOGIST_EMAIL_REPLY_TO?.trim()
      || process.env.RESEND_REPLY_TO?.trim()
      || process.env.EMAIL_REPLY_TO?.trim()
      || 'vivermaispsicoterapia@gmail.com',
  };
}

export function conteudoTriagemRecebida(
  lead: TriagemPacienteRecord,
  edicao?: EdicaoEmail
): ConteudoEmail {
  const nomePaciente = lead.nomeSocial?.trim() || lead.nomePaciente?.trim() || 'Paciente';
  const nomePacienteSeguro = escaparHtml(nomePaciente);
  const protocoloSeguro = escaparHtml(lead.protocolo);
  const servicoSeguro = escaparHtml(lead.servico || 'Psicoterapia');
  const textoPadrao = MODELOS_EMAIL.email_recebimento_paciente.modeloPadrao;

  return {
    subject: edicao?.assunto ?? `Solicitação de Agendamento Recebida (${lead.protocolo}) — Viver Mais Psicologia`,
    text: [
      `Olá, ${nomePaciente}!`,
      '',
      edicao?.texto ?? textoPadrao,
      '',
      `Protocolo de Acompanhamento: ${lead.protocolo}`,
      `Paciente: ${nomePaciente}`,
      `WhatsApp / Telefone informado: ${lead.telefone}`,
      `Serviço Solicitado: ${lead.servico || 'Psicoterapia'}`,
      '',
      'Próximos Passos:',
      'Sua solicitação foi registrada e está em encaminhamento pela Clínica Viver Mais Psicologia. Assim que o atendimento for confirmado com um(a) profissional compatível, você receberá pelo WhatsApp as próximas orientações para combinar o dia e horário da sua primeira sessão.',
      '',
      '⚠️ ATENÇÃO & SUPORTE DE EMERGÊNCIA:',
      'Se você ou alguém que você conhece estiver passando por uma crise emocional aguda, sofrimento intenso ou risco à vida, ligue imediatamente para o CVV no número 188 (ligação gratuita, 24 horas por dia) ou procure a Unidade de Pronto Atendimento (UPA) mais próxima.',
      '',
      'Com carinho e acolhimento,',
      'Equipe Viver Mais Psicologia',
    ].join('\n'),
    html: `<div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; margin: 0 auto; padding: 20px; line-height: 1.6;">
      <h2 style="color: #6b21a8; margin-top: 0;">Solicitação de Agendamento Recebida</h2>
      <p>Olá, <strong>${nomePacienteSeguro}</strong>!</p>
      <p>${edicao?.texto ? escaparHtml(edicao.texto).replace(/\n/g, '<br>') : 'Recebemos com sucesso a sua solicitação de atendimento na <strong>Clínica Viver Mais Psicologia</strong>.'}</p>

      <div style="background-color: #f3e8ff; border: 1px solid #d8b4fe; border-radius: 12px; padding: 16px; margin: 20px 0;">
        <p style="margin: 0 0 8px 0;"><strong>Protocolo:</strong> <span style="font-family: monospace; font-size: 1.1em; color: #581c87;">${protocoloSeguro}</span></p>
        <p style="margin: 0 0 8px 0;"><strong>Paciente:</strong> ${nomePacienteSeguro}</p>
        <p style="margin: 0 0 8px 0;"><strong>WhatsApp / Telefone informado:</strong> ${escaparHtml(lead.telefone)}</p>
        <p style="margin: 0;"><strong>Serviço:</strong> ${servicoSeguro}</p>
      </div>

      <h3 style="color: #334155; font-size: 1.1em;">Próximos Passos:</h3>
      <p>Sua solicitação foi registrada e está em encaminhamento pela Clínica Viver Mais Psicologia. Assim que o atendimento for confirmado com um(a) profissional compatível, você receberá pelo WhatsApp as próximas orientações para combinar o dia e horário da sua primeira sessão.</p>

      <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 12px; padding: 16px; margin: 24px 0;">
        <strong style="color: #991b1b; display: block; margin-bottom: 6px;">⚠️ Suporte e Acolhimento em Crise:</strong>
        <p style="margin: 0; font-size: 0.9em; color: #7f1d1d;">
          Se estiver passando por um momento de sofrimento agudo, crise ou risco à vida, ligue gratuitamente para o <strong>CVV no 188</strong> (Centro de Valorização da Vida — atendimento 24h) ou procure o serviço de emergência mais próximo.
        </p>
      </div>

      <p style="color: #64748b; font-size: 0.9em; margin-top: 30px; border-top: 1px solid #e2e8f0; padding-top: 15px;">
        Com carinho e acolhimento,<br />
        <strong>Equipe Viver Mais Psicologia</strong>
      </p>
    </div>`,
  };
}

export async function avisarTriagemRecebidaPorEmail(
  lead: TriagemPacienteRecord
): Promise<ResultadoEmailTriagem> {
  return comCanalERegistro('recebimento_paciente', `email-recebimento:${lead.id}`, lead.email,
    `protocolo:${lead.protocolo}`, () => modeloDeEmailVigente('email_recebimento_paciente', {
      nome_paciente: lead.nomeSocial?.trim() || lead.nomePaciente?.trim() || 'Paciente',
      protocolo: lead.protocolo,
      servico: lead.servico || 'Psicoterapia',
    }), (edicao) => enviarTriagemRecebida(lead, edicao));
}

async function enviarTriagemRecebida(
  lead: TriagemPacienteRecord,
  edicao: EdicaoEmail
): Promise<ResultadoEmailTriagem> {
  const destinatario = normalizarEmail(lead.email);
  if (!destinatario) return { situacao: 'destinatario_invalido' };

  const config = configuracaoEmail();
  if (!config) {
    console.info('[email] Confirmação ao paciente não enviada: provedor de e-mail não configurado.');
    return { situacao: 'provedor_desconfigurado' };
  }

  const conteudo = conteudoTriagemRecebida(lead, edicao);

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `triagem-received-${lead.id}`,
      },
      body: JSON.stringify({
        from: config.from,
        to: [destinatario],
        ...(config.replyTo ? { reply_to: config.replyTo } : {}),
        ...conteudo,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.warn(`[email] Provedor recusou confirmação ao paciente: HTTP ${response.status}.`);
      return { situacao: 'falha' };
    }
    return { situacao: 'enviada' };
  } catch (error) {
    console.warn('[email] Falha ao enviar confirmação ao paciente:', error instanceof Error ? error.message : error);
    return { situacao: 'falha' };
  }
}

function baseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/$/, '') ||
    'https://clinicavivermais.cloud'
  );
}

function rotuloTurno(turno?: string): string {
  return rotuloTurnoPreferencia(turno);
}

/**
 * O pedido de gênero do profissional, quando houve um.
 *
 * `undefined` para quem não pediu nada — a linha some do e-mail em vez de
 * anunciar "sem preferência", que não é informação que mude a conduta de quem
 * recebe o lead.
 */
function rotuloPreferenciaGenero(preferencia?: string): string | undefined {
  if (preferencia === 'FEMININO') return 'Psicóloga';
  if (preferencia === 'MASCULINO') return 'Psicólogo';
  return undefined;
}

function rotuloModalidade(modalidade?: string): string {
  switch (modalidade?.trim().toUpperCase()) {
    case 'SOCIAL':
      return 'Acessível (social)';
    case 'CASAL_SOCIAL':
      return 'Acessível (social) — casal';
    case 'FAMILIA_SOCIAL':
      return 'Acessível (social) — família';
    case 'PARTICULAR':
      return 'Particular';
    case 'CASAL_PARTICULAR':
      return 'Particular — casal';
    case 'FAMILIA_PARTICULAR':
      return 'Particular — família';
    default:
      return modalidade || 'Não informada';
  }
}

/** O aceite dispara as orientações ao paciente (especificação final, 5.03 e 7.02). */
const ORIENTACOES_NO_ACEITE =
  'Ao aceitar, o paciente recebe as orientações da clínica e você assume o contato para combinar o primeiro horário.';

function contextoDaOferta(tipo: TipoAlocacaoLead) {
  const direta = tipo === 'ESCOLHA_DIRETA';
  return {
    motivo_oferta: direta ? 'Um paciente escolheu você na Vitrine' : 'Você foi selecionado no Rodízio',
    introducao_oferta: direta
      ? 'Um paciente escolheu você diretamente na Vitrine da clínica para iniciar os atendimentos.'
      : INTRODUCAO_OFERTA_RODIZIO,
  };
}

export function conteudoAlocacaoPsicologo(
  lead: TriagemPacienteRecord,
  psicologo: CadastroPsicologoRecord,
  tipoAlocacao: TipoAlocacaoLead = lead.tipoAlocacao ?? 'RODIZIO',
  edicao?: EdicaoEmail
): ConteudoEmail {
  const nomePsicologo = psicologo.nomeSocial?.trim() || psicologo.nomeCompleto.trim();
  const nomePaciente = lead.nomeSocial?.trim()
    ? `${lead.nomeSocial.trim()} (${lead.nomePaciente})`
    : (lead.nomePaciente || 'Paciente');
  const nomePsicologoSeguro = escaparHtml(nomePsicologo);
  const nomePacienteSeguro = escaparHtml(nomePaciente);
  const protocoloSeguro = escaparHtml(lead.protocolo);
  const servicoSeguro = escaparHtml(lead.servico || 'Psicoterapia');
  const turnoSeguro = escaparHtml(rotuloTurno(lead.turno));
  const modalidadeSegura = escaparHtml(rotuloModalidade(lead.modalidade));
  const preferenciaGenero = rotuloPreferenciaGenero(lead.preferenciaGeneroPsicologo);

  const telefoneLimpo = lead.telefone.replace(/\D/g, '');
  const linkWhatsApp = telefoneLimpo ? `https://wa.me/${telefoneLimpo}` : undefined;

  const token = gerarTokenConfirmacao(lead.id, psicologo.id);
  const linkConfirmar = `${baseUrl()}/confirmar-contato/${lead.id}?psi=${encodeURIComponent(psicologo.id)}&t=${token}`;
  const linkEncaminhar = `${baseUrl()}/encaminhar-contato/${lead.id}?psi=${encodeURIComponent(psicologo.id)}&t=${token}`;
  const linkCockpit = `${baseUrl()}/pacientes`;

  const isEscolhaDireta = tipoAlocacao === 'ESCOLHA_DIRETA';

  const { motivo_oferta, introducao_oferta } = contextoDaOferta(tipoAlocacao);
  const assunto = edicao?.assunto ?? `[Novo Paciente] ${motivo_oferta} (${lead.protocolo}) — Viver Mais Psicologia`;
  const subtituloDestaque = edicao?.texto ? escaparHtml(edicao.texto).replace(/\n/g, '<br>') : introducao_oferta;

  const badgeTexto = isEscolhaDireta
    ? '✨ Paciente escolheu você diretamente na Vitrine'
    : '🔄 Selecionado pelo Rodízio Inteligente';

  const badgeBg = isEscolhaDireta ? '#f3e8ff' : '#eff6ff';
  const badgeColor = isEscolhaDireta ? '#6b21a8' : '#1d4ed8';
  const badgeBorder = isEscolhaDireta ? '#d8b4fe' : '#bfdbfe';

  const demandas = [
    ...(lead.necessidadesPaciente ?? []),
    ...(lead.necessidadesOutro ? [lead.necessidadesOutro] : []),
  ];
  // Prazo com que esta oferta foi enviada (5.02): o configurado pela Gestão.
  const prazo = rotuloPrazo(prazoDaOferta(lead));
  const prazoCurto = `${prazoDaOferta(lead)}h`;
  const prazoTitulo = prazo.replace('horas', 'Horas').replace('hora', 'Hora');
  const responsavel = responsavelDoPrimeiroContato(lead);

  const linhasTexto = [
    `Olá, ${nomePsicologo}!`,
    '',
    edicao?.texto ?? (isEscolhaDireta
      ? 'Você recebeu uma nova solicitação de atendimento por ESCOLHA DIRETA na Vitrine da Clínica Viver Mais Psicologia.'
      : 'Você foi selecionado no RODÍZIO INTELIGENTE de atendimentos da Clínica Viver Mais Psicologia.'),
    '',
    `⏰ ATENÇÃO AO PRAZO PARA RESPOSTA (${prazo.toUpperCase()}):`,
    `• Você tem até ${prazo} para aceitar ou recusar esta solicitação pelo link abaixo.`,
    `• ${ORIENTACOES_NO_ACEITE}`,
    isEscolhaDireta
      ? '• Se não puder atender, recuse pelo link: a coordenação da clínica decidirá o encaminhamento.'
      : '• Caso não possa atender esta solicitação no momento, encaminhe-a imediatamente para que o paciente seja direcionado ao próximo psicólogo da fila.',
    isEscolhaDireta
      ? `• Sem resposta em ${prazo}, a solicitação seguirá para a coordenação da clínica.`
      : `• Se o prazo de ${prazo} expirar sem resposta, o paciente será encaminhado automaticamente a outro profissional credenciado.`,
    '',
    'Dados da Solicitação:',
    `• Paciente: ${nomePaciente}`,
    `• WhatsApp / Telefone: ${lead.telefone}${linkWhatsApp ? ` (${linkWhatsApp})` : ''}`,
    ...(responsavel
      ? [`• Responsável (primeiro contato e cobranças): ${responsavel.nome}${responsavel.telefone ? ` — ${responsavel.telefone}` : ''}`]
      : []),
    `• Serviço: ${lead.servico || 'Psicoterapia'}`,
    `• Modalidade: ${rotuloModalidade(lead.modalidade)}`,
    `• Turno de Preferência: ${rotuloTurno(lead.turno)}`,
    ...(lead.idade ? [`• Idade: ${lead.idade}`] : []),
    ...(lead.genero ? [`• Gênero: ${lead.genero}`] : []),
    ...(lead.paraQuemE ? [`• Atendimento para: ${lead.paraQuemE}`] : []),
    ...(preferenciaGenero ? [`• Pediu ser atendido(a) por: ${preferenciaGenero}`] : []),
    ...(lead.opcaoAvaliacaoPsicologica ? [`• Tipo de Avaliação: ${lead.opcaoAvaliacaoPsicologica}`] : []),
    ...(lead.possuiConvenio === 'SIM' && lead.convenioSelecionado && lead.convenioSelecionado !== 'Nenhum'
      ? [`• Convênio: ${lead.convenioSelecionado}`]
      : []),
    ...(demandas.length > 0 ? [`• Demandas/Queixas Informadas: ${demandas.join(', ')}`] : []),
    `• Protocolo: ${lead.protocolo}`,
    '',
    'Ações Rápidas:',
    `1. Aceitar o paciente: ${linkConfirmar}`,
    isEscolhaDireta
      ? `2. Recusar e devolver à coordenação: ${linkEncaminhar}`
      : `2. Encaminhar para o Próximo Colega: ${linkEncaminhar}`,
    '',
    `Acesse Meus Pacientes para gerenciar seus atendimentos: ${linkCockpit}`,
    '',
    'Atenciosamente,',
    'Equipe Viver Mais Psicologia',
  ];

  const html = `<div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 620px; margin: 0 auto; padding: 20px; line-height: 1.6;">
    <div style="text-align: center; margin-bottom: 24px;">
      <h2 style="color: #6b21a8; margin: 0 0 6px 0;">Viver Mais Psicologia</h2>
      <p style="font-size: 13px; color: #64748b; margin: 0; text-transform: uppercase; letter-spacing: 1px; font-weight: bold;">Nova Solicitação de Agendamento</p>
    </div>

    <div style="background-color: ${badgeBg}; border: 1px solid ${badgeBorder}; border-radius: 10px; padding: 10px 16px; margin-bottom: 20px; text-align: center;">
      <span style="color: ${badgeColor}; font-weight: bold; font-size: 14px;">${badgeTexto}</span>
    </div>

    <p style="font-size: 16px; margin: 0 0 12px 0;">Olá, <strong>${nomePsicologoSeguro}</strong>!</p>
    <p style="margin: 0 0 20px 0; color: #334155;">${subtituloDestaque}</p>

    <!-- ALERTA DE 24 HORAS -->
    <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 12px; padding: 16px; margin: 20px 0;">
      <strong style="color: #b45309; font-size: 15px; display: block; margin-bottom: 6px;">⏰ Prazo de Ação: até ${prazoTitulo}</strong>
      <p style="margin: 0 0 8px 0; font-size: 13.5px; color: #92400e;">
        Você tem <strong>até ${prazo}</strong> para <strong>aceitar</strong> ou <strong>recusar</strong> esta solicitação. ${ORIENTACOES_NO_ACEITE}
      </p>
      <p style="margin: 0; font-size: 12.5px; color: #b45309; font-style: italic;">
        ${isEscolhaDireta
          ? `*Sem resposta em ${prazoCurto}, a solicitação seguirá para a coordenação da clínica, que decidirá o encaminhamento.`
          : `*Caso não haja resposta em ${prazoCurto}, o sistema efetuará o transbordo automático para o próximo psicólogo da fila, garantindo agilidade no acolhimento.`}
      </p>
    </div>

    <!-- DADOS DO PACIENTE -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; margin: 20px 0;">
      <h3 style="color: #0f172a; font-size: 15px; margin: 0 0 12px 0; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">
        📋 Detalhes da Solicitação
      </h3>
      <table style="width: 100%; font-size: 14px; border-collapse: collapse;">
        <tr>
          <td style="padding: 6px 0; color: #64748b; width: 140px;"><strong>Paciente:</strong></td>
          <td style="padding: 6px 0; color: #0f172a;"><strong>${nomePacienteSeguro}</strong></td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;"><strong>WhatsApp:</strong></td>
          <td style="padding: 6px 0;">
            <a href="${linkWhatsApp ?? '#'}" style="color: #059669; font-weight: bold; text-decoration: none;">
              ${escaparHtml(lead.telefone)} ↗ (Abrir conversa)
            </a>
          </td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;"><strong>Serviço:</strong></td>
          <td style="padding: 6px 0; color: #0f172a;">${servicoSeguro}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;"><strong>Modalidade:</strong></td>
          <td style="padding: 6px 0; color: #0f172a;">${modalidadeSegura}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;"><strong>Turno:</strong></td>
          <td style="padding: 6px 0; color: #0f172a;">${turnoSeguro}</td>
        </tr>
        ${lead.idade ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Idade:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(String(lead.idade))} anos</td></tr>` : ''}
        ${lead.genero ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Gênero:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(lead.genero)}</td></tr>` : ''}
        ${preferenciaGenero ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Pediu ser atendido(a) por:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(preferenciaGenero)}</td></tr>` : ''}
        ${lead.opcaoAvaliacaoPsicologica ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Avaliação:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(lead.opcaoAvaliacaoPsicologica)}</td></tr>` : ''}
        ${lead.possuiConvenio === 'SIM' && lead.convenioSelecionado && lead.convenioSelecionado !== 'Nenhum' ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Convênio:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(lead.convenioSelecionado)}</td></tr>` : ''}
        ${demandas.length > 0 ? `<tr><td style="padding: 6px 0; color: #64748b;"><strong>Demandas:</strong></td><td style="padding: 6px 0; color: #0f172a;">${escaparHtml(demandas.join(', '))}</td></tr>` : ''}
        <tr>
          <td style="padding: 6px 0; color: #64748b;"><strong>Protocolo:</strong></td>
          <td style="padding: 6px 0; font-family: monospace; color: #6b21a8; font-weight: bold;">${protocoloSeguro}</td>
        </tr>
      </table>
    </div>

    <!-- BOTÕES DE AÇÃO -->
    <div style="margin: 28px 0; text-align: center;">
      <a href="${linkConfirmar}" style="display: inline-block; background-color: #059669; color: #ffffff; padding: 12px 24px; border-radius: 8px; font-weight: bold; text-decoration: none; margin-right: 10px; margin-bottom: 10px; font-size: 14px;">
        ✓ Aceitar o paciente
      </a>
      <a href="${linkEncaminhar}" style="display: inline-block; background-color: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; padding: 12px 24px; border-radius: 8px; font-weight: bold; text-decoration: none; margin-bottom: 10px; font-size: 14px;">
        ⇄ ${isEscolhaDireta ? 'Recusar e devolver à coordenação' : 'Encaminhar para a Fila'}
      </a>
    </div>

    <p style="text-align: center; margin-top: 24px;">
      <a href="${linkCockpit}" style="color: #6b21a8; font-size: 13px; font-weight: bold; text-decoration: none;">
        Acessar Meus Pacientes →
      </a>
    </p>

    <p style="color: #94a3b8; font-size: 12px; margin-top: 30px; border-top: 1px solid #e2e8f0; padding-top: 15px; text-align: center;">
      Clínica Viver Mais Psicologia • Notificação Automática de Alocação de Paciente
    </p>
  </div>`;

  return {
    subject: assunto,
    text: linhasTexto.join('\n'),
    html,
  };
}

export async function avisarAlocacaoPsicologoPorEmail(
  lead: TriagemPacienteRecord,
  psicologo: CadastroPsicologoRecord,
  tipoAlocacao: TipoAlocacaoLead = lead.tipoAlocacao ?? 'RODIZIO'
): Promise<ResultadoEmailTriagem> {
  return comCanalERegistro('alocacao_psicologo', `email-alocacao:${lead.id}:${psicologo.id}`, psicologo.email,
    `protocolo:${lead.protocolo}`, () => modeloDeEmailVigente('email_alocacao_psicologo', {
      ...contextoDaOferta(tipoAlocacao),
      nome_profissional: psicologo.nomeSocial?.trim() || psicologo.nomeCompleto.trim(),
      protocolo: lead.protocolo,
    }), (edicao) => enviarAlocacaoPsicologo(lead, psicologo, tipoAlocacao, edicao));
}

async function enviarAlocacaoPsicologo(
  lead: TriagemPacienteRecord,
  psicologo: CadastroPsicologoRecord,
  tipoAlocacao: TipoAlocacaoLead,
  edicao: EdicaoEmail
): Promise<ResultadoEmailTriagem> {
  const destinatario = normalizarEmail(psicologo.email);
  if (!destinatario) return { situacao: 'destinatario_invalido' };

  const config = configuracaoEmail();
  if (!config) {
    console.info('[email] Notificação ao psicólogo não enviada: provedor de e-mail não configurado.');
    return { situacao: 'provedor_desconfigurado' };
  }

  const conteudo = conteudoAlocacaoPsicologo(lead, psicologo, tipoAlocacao, edicao);

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `triagem-alocacao-psi-${lead.id}-${psicologo.id}`,
      },
      body: JSON.stringify({
        from: config.from,
        to: [destinatario],
        ...(config.replyTo ? { reply_to: config.replyTo } : {}),
        ...conteudo,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.warn(`[email] Provedor recusou notificação ao psicólogo: HTTP ${response.status}.`);
      return { situacao: 'falha' };
    }
    return { situacao: 'enviada' };
  } catch (error) {
    console.warn('[email] Falha ao enviar notificação ao psicólogo:', error instanceof Error ? error.message : error);
    return { situacao: 'falha' };
  }
}
