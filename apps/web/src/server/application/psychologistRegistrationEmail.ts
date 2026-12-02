import 'server-only';

import { MODELOS_EMAIL, type FinalidadeEmailEditavel } from '@/lib/avisos/catalogoEmail';
import { registrarEnvioDeAviso } from '@/server/communication/avisosEnviosRepository';
import { modeloDeEmailVigente } from './modelosAvisos';
import type { CadastroPsicologoRecord } from './persistence';
import { montarEmailViverMais } from './viverMaisEmailTemplate';
import { dataHoraBrasilia, type ComprovanteGerado } from './termoAdesaoComprovante';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

type SituacaoEmail =
  | 'enviada'
  | 'destinatario_invalido'
  | 'provedor_desconfigurado'
  | 'falha';

export interface ResultadoEmailPsicologo {
  situacao: SituacaoEmail;
  codigo?: number;
  detalhe?: string;
}

type EdicaoEmail = { assunto?: string; texto?: string };

function paragrafosEditados(texto: string): string[] {
  return escaparHtml(texto).split(/\n{2,}/).map((paragrafo) => paragrafo.replace(/\n/g, '<br>'));
}

interface ConteudoEmail {
  subject: string;
  text: string;
  html: string;
  attachments?: Array<{ filename: string; content: string }>;
}

function nomeDeExibicao(record: CadastroPsicologoRecord): string {
  return record.nomeSocial?.trim() || record.nomeCompleto.trim();
}

export function normalizarEmail(value: string | undefined): string | undefined {
  const email = value?.trim().toLocaleLowerCase('pt-BR');
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

export function escaparHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] as string);
}

/**
 * Mantém no log e na resposta autenticada somente a explicação operacional do
 * provedor. Endereços de e-mail são ocultados e respostas inesperadamente
 * grandes são truncadas para não transformar logs em depósito de dados.
 */
export async function detalheSeguroDaFalha(response: Response): Promise<string | undefined> {
  try {
    const raw = await response.text();
    if (!raw.trim()) return undefined;
    let detalhe = raw;
    try {
      const json = JSON.parse(raw) as { message?: unknown; error?: unknown; name?: unknown };
      detalhe = [json.message, json.error, json.name]
        .find((value): value is string => typeof value === 'string' && Boolean(value.trim()))
        ?? raw;
    } catch {
      // Respostas não JSON continuam úteis, desde que sanitizadas abaixo.
    }
    return detalhe
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email oculto]')
      .replace(/(\b(?:token|key|secret)=)[^&\s]+/gi, '$1[oculto]')
      .replace(/\bre_[A-Za-z0-9_-]+\b/g, '[chave oculta]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240) || undefined;
  } catch {
    return undefined;
  }
}

export function configuracaoEmail() {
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

export function conteudoCadastroRecebido(nome: string, edicao?: EdicaoEmail): ConteudoEmail {
  const seguro = escaparHtml(nome);
  return {
    subject: edicao?.assunto ?? MODELOS_EMAIL.email_cadastro_psicologo_recebido.email.assuntoPadrao,
    text: [
      `Olá, ${nome}!`,
      '',
      edicao?.texto ?? MODELOS_EMAIL.email_cadastro_psicologo_recebido.modeloPadrao,
      '',
      'Equipe Viver Mais Psicologia',
    ].join('\n'),
    html: montarEmailViverMais({
      preheader: 'Recebemos seu cadastro profissional. Nossa equipe já iniciou a análise.',
      eyebrow: 'Credenciamento profissional',
      titulo: 'Seu cadastro chegou até nós',
      saudacao: `Olá, <strong>${seguro}</strong>!`,
      paragrafos: edicao?.texto ? paragrafosEditados(edicao.texto) : [
        'Seja bem-vindo(a) à Viver Mais Psicologia.',
        'Recebemos seu cadastro profissional e seu perfil já está sendo analisado com cuidado pela nossa gestão.',
        '<strong style="color:#2a2028;">Nenhuma ação é necessária neste momento.</strong>',
      ],
    }),
  };
}

export function conteudoCadastroAprovado(
  nome: string,
  portalUrl: string,
  activationUrl?: string,
  aceitoEm?: string,
  edicao?: EdicaoEmail
): ConteudoEmail {
  const seguro = escaparHtml(nome);
  const portalSeguro = escaparHtml(portalUrl);
  const ativacaoSegura = activationUrl ? escaparHtml(activationUrl) : undefined;
  return {
    subject: edicao?.assunto ?? MODELOS_EMAIL.email_cadastro_psicologo_aprovado.email.assuntoPadrao,
    text: [
      `Olá, ${nome}!`,
      '',
      edicao?.texto ?? MODELOS_EMAIL.email_cadastro_psicologo_aprovado.modeloPadrao,
      ...(aceitoEm ? ['', `Segue em anexo seu Comprovante de Aceite Eletrônico do Termo de Adesão. Aceito em: ${dataHoraBrasilia(aceitoEm)}.`] : []),
      '',
      `Portal: ${portalUrl}`,
      ...(activationUrl ? [`Cadastre sua senha: ${activationUrl}`] : []),
      '',
      ...(activationUrl ? ['O link de criação da senha é individual, pode ser usado uma única vez e expira em 72 horas.'] : []),
      'A Viver Mais nunca solicitará sua senha por e-mail ou WhatsApp.',
      '',
      'Equipe Viver Mais Psicologia',
    ].join('\n'),
    html: montarEmailViverMais({
      preheader: ativacaoSegura
        ? 'Seu cadastro foi aprovado. Crie sua senha para começar.'
        : 'Seu cadastro foi aprovado. O portal Viver Mais já está disponível.',
      eyebrow: 'Cadastro aprovado',
      titulo: 'Boas-vindas à Viver Mais',
      saudacao: `Olá, <strong>${seguro}</strong>!`,
      paragrafos: [
        ...(edicao?.texto ? paragrafosEditados(edicao.texto) : [
          'Seu cadastro profissional foi <strong style="color:#43265e;">aprovado</strong>. É uma alegria ter você com a gente.',
        ]),
        ativacaoSegura
          ? 'Para começar, cadastre sua senha pessoal usando o botão abaixo. Depois disso, seu acesso ao portal estará liberado.'
          : 'Seu acesso já está disponível. Entre no portal para continuar sua jornada com a clínica.',
        ...(aceitoEm ? [`Segue em anexo seu <strong>Comprovante de Aceite Eletrônico</strong> do Termo de Adesão. Aceito em: ${escaparHtml(dataHoraBrasilia(aceitoEm))}.`] : []),
      ],
      acaoPrincipal: ativacaoSegura
        ? { label: 'Cadastrar minha senha', href: ativacaoSegura }
        : { label: 'Acessar o portal', href: portalSeguro },
      acaoSecundaria: ativacaoSegura
        ? { label: 'Acessar o portal', href: portalSeguro }
        : undefined,
      aviso: ativacaoSegura
        ? 'O link para criar sua senha é individual, funciona uma única vez e expira em 72 horas. A Viver Mais nunca solicitará sua senha por e-mail ou WhatsApp.'
        : 'A Viver Mais nunca solicitará sua senha por e-mail ou WhatsApp.',
    }),
  };
}

async function enviar(
  record: CadastroPsicologoRecord,
  idempotencyKey: string,
  conteudo: ConteudoEmail
): Promise<ResultadoEmailPsicologo> {
  const destinatario = normalizarEmail(record.email);
  if (!destinatario) return { situacao: 'destinatario_invalido' };
  const config = configuracaoEmail();
  if (!config) {
    console.warn('[email] Confirmação de credenciamento não enviada: provedor desconfigurado.');
    return { situacao: 'provedor_desconfigurado' };
  }

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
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
      const detalhe = await detalheSeguroDaFalha(response);
      console.warn(
        `[email] Provedor recusou credenciamento: HTTP ${response.status}${detalhe ? ` — ${detalhe}` : ''}.`
      );
      return { situacao: 'falha', codigo: response.status, detalhe };
    }
    return { situacao: 'enviada' };
  } catch (error) {
    console.warn('[email] Falha ao enviar credenciamento:', error instanceof Error ? error.message : error);
    return { situacao: 'falha' };
  }
}

async function enviarComModelo(
  record: CadastroPsicologoRecord,
  finalidade: FinalidadeEmailEditavel,
  idempotencyKey: string,
  montar: (nome: string, edicao: EdicaoEmail) => ConteudoEmail
): Promise<ResultadoEmailPsicologo> {
  const nome = nomeDeExibicao(record);
  const edicao = await modeloDeEmailVigente(finalidade, { nome_profissional: nome });
  const resultado = await enviar(record, idempotencyKey, montar(nome, edicao));
  await registrarEnvioDeAviso({
    finalidade, chaveDedupe: idempotencyKey, canal: 'email', destinatarioTipo: 'psicologo',
    destino: record.email, referencia: `cadastro:${record.id}`,
    situacao: resultado.situacao, modeloVersao: edicao.versao,
  });
  return resultado;
}

export async function avisarCadastroRecebidoPorEmail(
  record: CadastroPsicologoRecord
): Promise<ResultadoEmailPsicologo> {
  return enviarComModelo(record, 'email_cadastro_psicologo_recebido',
    `psychologist-registration-received-${record.id}`, conteudoCadastroRecebido);
}

export async function avisarCadastroAprovadoPorEmail(
  record: CadastroPsicologoRecord,
  portalUrl: string,
  activationUrl?: string,
  tentativaId?: string,
  comprovante?: ComprovanteGerado
): Promise<ResultadoEmailPsicologo> {
  return enviarComModelo(
    record, 'email_cadastro_psicologo_aprovado',
    `psychologist-registration-approved-${record.id}${tentativaId ? `-${tentativaId}` : ''}`,
    (nome, edicao) => ({
      ...conteudoCadastroAprovado(nome, portalUrl, activationUrl,
        comprovante ? record.aceiteTermoAdesao?.aceitoEm : undefined, edicao),
      ...(comprovante ? { attachments: [{ filename: comprovante.arquivo, content: comprovante.pdf.toString('base64') }] } : {}),
    })
  );
}
