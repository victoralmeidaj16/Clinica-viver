import { expect, it, vi } from 'vitest';
import { DEFAULT_ATTENDANCE_PRICES } from '@/lib/attendancePricing';
import { NaoAutorizadoError } from '@/server/viverMaisGestaoAuth';
import { GET, PUT } from './route';

const mocks = vi.hoisted(() => ({ autor: vi.fn(), ler: vi.fn(), gravar: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/server/application/autorGestao', () => ({ exigirGestaoComAutor: mocks.autor }));
vi.mock('@/server/application/configuracaoGestao', () => ({
  lerConfiguracaoGestao: mocks.ler,
  gravarConfiguracaoGestao: mocks.gravar,
}));
vi.mock('@/server/oci/runtime', () => ({ isMysqlConfigured: () => false }));

it('grava a tabela validada na organização da sessão e a devolve no formato que a tela usa', async () => {
  const autor = { usuarioRef: 'admin-ficticio' };
  mocks.autor.mockResolvedValue({ sessao: { organizationId: 'clinica-a' }, autor });
  const tabela = { ...DEFAULT_ATTENDANCE_PRICES, AVALIACAO: { social: 12000, particular: 18000 } };
  const enviar = (body: unknown) => PUT(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }));
  expect((await enviar({ AVALIACAO: tabela.AVALIACAO })).status).toBe(400);
  expect(mocks.gravar).not.toHaveBeenCalled();
  const resposta = await enviar(tabela);
  expect(await resposta.json()).toEqual({ success: true, data: tabela });
  expect(mocks.gravar).toHaveBeenCalledWith('clinica-a', 'precos_padrao_atendimento', tabela, autor, expect.any(Date), DEFAULT_ATTENDANCE_PRICES);
  mocks.ler.mockResolvedValue({ valor: tabela });
  expect(await (await GET()).json()).toEqual({ success: true, data: tabela });
  mocks.autor.mockRejectedValue(new NaoAutorizadoError(403, 'Acesso restrito'));
  expect((await enviar(tabela)).status).toBe(403);
  expect(mocks.gravar).toHaveBeenCalledTimes(1);
});
