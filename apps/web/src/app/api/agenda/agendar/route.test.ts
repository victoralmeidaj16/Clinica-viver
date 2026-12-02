import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  profile: vi.fn(),
  charge: vi.fn(),
  book: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/server/http/publicRequest', () => ({ rateLimited: () => false, validCpf: () => true }));
vi.mock('@/server/scheduling/agendaRepository', () => ({
  identifyPatient: async () => ({ nome: 'Paciente fictício', professionalName: 'Profissional fictício' }),
  bookAppointments: mocks.book,
  getContatosDaSessao: async () => null,
}));
vi.mock('@/server/scheduling/agendaAvisos', () => ({ avisarSessaoMarcada: vi.fn() }));
vi.mock('@/server/payments/sessionCharge', () => ({ garantirCobrancaDaSessao: mocks.charge }));
vi.mock('@/server/payments/paymentLinkRepository', () => ({ getSessionPaymentProfile: mocks.profile }));

import { POST } from './route';

describe('confirmação do agendamento público', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.book.mockResolvedValue({ ok: true, agendamentos: [{ agendamentoId: 'a1', inicio: '2026-11-04T00:00:00.000Z', fim: '2026-11-04T00:50:00.000Z', modalidade: 'online', linkPagamento: '/pagar/sessao/teste' }] });
    mocks.charge.mockResolvedValue('skipped');
    mocks.profile.mockResolvedValue({ fundedByCompany: true, companyName: 'Empresa fictícia' });
  });

  const request = () => new Request('http://localhost/api/agenda/agendar', { method: 'POST', body: JSON.stringify({ token: 'a'.repeat(32), cpf: '12345678901', inicio: '2026-11-04T00:00:00.000Z' }) });

  it('orienta a procurar a clínica quando o público impede a reserva', async () => {
    mocks.book.mockResolvedValue({ ok: false, motivo: 'PUBLICO_INCOMPATIVEL' });
    const response = await POST(request());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('clínica') });
    expect(mocks.charge).not.toHaveBeenCalled();
  });

  it('confirma todas as datas e sinaliza falha de emissão mesmo com perfil de pagamento disponível', async () => {
    const sessions = ['04', '11'].map((day) => ({ agendamentoId: day, inicio: `2026-11-${day}T12:00:00.000Z`,
      fim: `2026-11-${day}T12:50:00.000Z`, modalidade: 'online', linkPagamento: `/pagar/sessao/${day}` }));
    mocks.book.mockResolvedValue({ ok: true, agendamentos: sessions });
    mocks.charge.mockResolvedValueOnce('failed').mockResolvedValueOnce('created');
    mocks.profile.mockResolvedValue({ fundedByCompany: false });
    const response = await POST(new Request('http://localhost/api/agenda/agendar', { method: 'POST',
      body: JSON.stringify({ token: 'a'.repeat(32), cpf: '12345678901', inicios: sessions.map((s) => s.inicio) }) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, pagamentoIndisponivel: true, sessoes: sessions });
    expect(mocks.book).toHaveBeenCalledOnce();
    expect(mocks.charge.mock.calls).toEqual([['04'], ['11']]);
  });

  it('mantém a reserva confirmada quando os dados de pagamento falham', async () => {
    mocks.profile.mockRejectedValue(new Error('indisponível'));
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, pagamentoIndisponivel: true, sessoes: [{ inicio: '2026-11-04T00:00:00.000Z' }] });
    expect(mocks.book).toHaveBeenCalledOnce();
  });

  it('apresenta o custeio quando os dados estão disponíveis', async () => {
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ success: true, pagamentoIndisponivel: false, sessoes: [{ custeadoPelaEmpresa: true }] });
  });
});

it('recusa acessibilidade inválida sem reservar nem cobrar', async () => {
  mocks.book.mockClear(); mocks.charge.mockClear();
  const response = await POST(new Request('http://localhost/api/agenda/agendar', { method: 'POST',
    body: JSON.stringify({ token: 'a'.repeat(32), cpf: '12345678901', inicio: '2099-01-01T12:00:00Z', acessibilidade: { necessita: 'SIM' } }) }));
  expect(response.status).toBe(400);
  expect(mocks.book).not.toHaveBeenCalled();
  expect(mocks.charge).not.toHaveBeenCalled();
});
