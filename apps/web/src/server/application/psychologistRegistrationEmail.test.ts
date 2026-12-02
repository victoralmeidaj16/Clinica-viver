import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { CadastroPsicologoRecord } from './persistence';
import {
  avisarCadastroAprovadoPorEmail,
  avisarCadastroRecebidoPorEmail,
  conteudoCadastroAprovado,
  conteudoCadastroRecebido,
} from './psychologistRegistrationEmail';

const cadastro: CadastroPsicologoRecord = {
  id: 'psi-cad-1',
  nomeCompleto: 'Ana & Silva',
  crp: '12/34567',
  whatsapp: '5548999999999',
  email: ' ANA@EXAMPLE.COM ',
  status: 'EM_ANALISE',
  criadoEm: '2026-08-25T12:00:00.000Z',
};

describe('e-mails do credenciamento de psicólogo', () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_teste';
    process.env.PSYCHOLOGIST_EMAIL_FROM = 'Viver Mais <atendimento@example.com>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.RESEND_API_KEY;
    delete process.env.NFSE_EMAIL_FROM;
    delete process.env.PSYCHOLOGIST_EMAIL_FROM;
    delete process.env.PSYCHOLOGIST_EMAIL_REPLY_TO;
  });

  it('confirma o recebimento do cadastro no primeiro e-mail', () => {
    const conteudo = conteudoCadastroRecebido('Ana & Silva');
    expect(conteudo.text).toContain('Recebemos seu cadastro profissional');
    expect(conteudo.text).not.toContain('Em até 24 horas');
    expect(conteudo.html).toContain('Ana &amp; Silva');
    expect(conteudo.html).toContain('logo-viver-mais.png');
    expect(conteudo.html).toContain('Seu cadastro chegou até nós');
  });

  it('inclui portal, criação de senha e validade no e-mail de aprovação', () => {
    const conteudo = conteudoCadastroAprovado(
      'Ana',
      'https://clinicavivermais.cloud/login',
      'https://clinicavivermais.cloud/ativar-conta?token=seguro'
    );
    expect(conteudo.text).toContain('Portal: https://clinicavivermais.cloud/login');
    expect(conteudo.text).toContain('expira em 72 horas');
    expect(conteudo.html).toContain('Cadastrar minha senha');
    expect(conteudo.html).toContain('Boas-vindas à Viver Mais');
    expect(conteudo.html).toContain('background:#43265e');
  });

  it('orienta acesso ao portal sem inventar nova senha para conta já existente', () => {
    const conteudo = conteudoCadastroAprovado(
      'Ana',
      'https://clinicavivermais.cloud/login'
    );
    expect(conteudo.text).toContain('Portal: https://clinicavivermais.cloud/login');
    expect(conteudo.text).not.toContain('Cadastre sua senha');
  });

  it('envia a confirmação imediata com destinatário e chave idempotente', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(avisarCadastroRecebidoPorEmail(cadastro)).resolves.toEqual({ situacao: 'enviada' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(
      'psychologist-registration-received-psi-cad-1'
    );
    expect(JSON.parse(String(init.body)).to).toEqual(['ana@example.com']);
  });

  it('envia o link de acesso no e-mail posterior à aprovação', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const activationUrl = 'https://clinicavivermais.cloud/ativar-conta?token=seguro';

    await expect(avisarCadastroAprovadoPorEmail(
      cadastro,
      'https://clinicavivermais.cloud/login',
      activationUrl
    )).resolves.toEqual({ situacao: 'enviada' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).text).toContain(activationUrl);
  });

  it('anexa o comprovante no mesmo e-mail da senha com a data original do aceite', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const aprovado: CadastroPsicologoRecord = { ...cadastro, status: 'APROVADO',
      aceiteTermoAdesao: { versao: '2026.2', aceitoEm: '2026-10-15T17:32:10.000Z', hashAlgoritmo: 'SHA-256' } };
    const comprovante = { pdf: Buffer.from('%PDF-teste'), arquivo: 'comprovante.pdf',
      sha256: 'b'.repeat(64), codigoVerificacao: 'c'.repeat(64) };
    await avisarCadastroAprovadoPorEmail(aprovado, 'https://example.com/login',
      'https://example.com/ativar-conta?token=ficticio', 'tentativa', comprovante);
    expect(fetchMock).toHaveBeenCalledOnce();
    const enviado = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(enviado.to).toEqual(['ana@example.com']);
    expect(enviado.cc).toBeUndefined();
    expect(enviado.text).toContain('Cadastre sua senha: https://example.com/ativar-conta?token=ficticio');
    expect(enviado.text).toContain('15 de outubro de 2026');
    expect(enviado.text).toContain('14:32:10');
    expect(enviado.html).toContain('Comprovante de Aceite Eletrônico');
    expect(enviado.attachments).toEqual([{ filename: 'comprovante.pdf', content: comprovante.pdf.toString('base64') }]);
  });

  it('escapa o texto personalizado no HTML e preserva o botão de ativação', () => {
    const ativacao = 'https://example.test/ativar-conta?token=ficticio';
    const conteudo = conteudoCadastroAprovado('Ana', 'https://example.test/login', ativacao, undefined, {
      assunto: 'Bem-vinda à clínica',
      texto: 'Orientação <personalizada>.',
    });

    expect(conteudo.subject).toBe('Bem-vinda à clínica');
    expect(conteudo.text).toContain('Orientação <personalizada>.');
    expect(conteudo.text).toContain(ativacao);
    expect(conteudo.html).toContain('Orientação &lt;personalizada&gt;.');
    expect(conteudo.html).toContain(`href="${ativacao}"`);
    expect(conteudo.html).not.toContain('Orientação <personalizada>.');
  });

  it('devolve o motivo sanitizado quando o Resend recusa o envio', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      name: 'validation_error',
      message: 'The domain is not verified for ana@example.com; token=https://x.test?t=1&token=segredo',
    }), { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(avisarCadastroAprovadoPorEmail(
      cadastro,
      'https://clinicavivermais.cloud/login'
    )).resolves.toEqual({
      situacao: 'falha',
      codigo: 403,
      detalhe: 'The domain is not verified for [email oculto]; token=[oculto]&token=[oculto]',
    });
  });

  it('usa uma chave idempotente nova no reenvio', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await avisarCadastroAprovadoPorEmail(
      cadastro,
      'https://clinicavivermais.cloud/login',
      undefined,
      'tentativa-2'
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(
      'psychologist-registration-approved-psi-cad-1-tentativa-2'
    );
  });

  it('usa o domínio da clínica como remetente e o Gmail como reply-to padrão na ausência de variáveis específicas', async () => {
    delete process.env.NFSE_EMAIL_FROM;
    delete process.env.PSYCHOLOGIST_EMAIL_FROM;
    delete process.env.PSYCHOLOGIST_EMAIL_REPLY_TO;
    delete process.env.NFSE_EMAIL_REPLY_TO;

    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(avisarCadastroRecebidoPorEmail(cadastro)).resolves.toEqual({ situacao: 'enviada' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.from).toBe('Viver Mais Psicologia <atendimento@clinicavivermais.cloud>');
    expect(body.reply_to).toBe('vivermaispsicoterapia@gmail.com');
  });

  it('preserva o cadastro quando o provedor não está configurado', async () => {
    delete process.env.RESEND_API_KEY;
    await expect(avisarCadastroRecebidoPorEmail(cadastro)).resolves.toEqual({
      situacao: 'provedor_desconfigurado',
    });
  });
});
