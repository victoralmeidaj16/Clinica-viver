import { beforeEach, expect, it, vi } from 'vitest';
import type { CaptureRepository, CaptureState } from '@/server/persistence/captureRepository';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ provisionar: vi.fn(), whatsapp: vi.fn(), email: vi.fn(), mutate: vi.fn<CaptureRepository['mutate']>() }));
vi.mock('@/server/viverMaisGestaoAuth', () => ({ exigirGestao: async () => {}, NaoAutorizadoError: class extends Error {} }));
vi.mock('@/server/oci/runtime', () => ({ isMysqlConfigured: () => true }));
vi.mock('@/server/application/catalogoCursos', () => ({ obterCatalogoCursos: async () => [] }));
vi.mock('@/server/application/psychologistAccess', async (original) => ({
  ...await original<typeof import('@/server/application/psychologistAccess')>(),
  provisionPsychologistAccess: mocks.provisionar, markWelcomeSent: vi.fn(),
}));
vi.mock('@/server/application/viverMaisWhatsApp', () => ({ avisarBoasVindasPsicologo: mocks.whatsapp }));
vi.mock('@/server/application/psychologistRegistrationEmail', () => ({ avisarCadastroAprovadoPorEmail: mocks.email }));
vi.mock('@/server/persistence/captureRepository', () => ({ getCaptureRepository: () => ({ mutate: mocks.mutate }) }));
import { PATCH } from './route';

let state: CaptureState;
beforeEach(() => {
  vi.clearAllMocks();
  state = { triagensPacientes: [], cadastrosPsicologos: [{
    id: 'psi', nomeCompleto: 'Profissional fictício', crp: '00/00000', whatsapp: '11999990000',
    email: 'teste@example.com', estadoUf: 'SP', cidade: 'São Paulo', genero: 'OUTRO', generoOutro: 'Teste',
    status: 'EM_ANALISE', criadoEm: '2026-10-01T00:00:00Z',
  }] };
  mocks.mutate.mockImplementation(async (mutator) => {
    const { next, result } = mutator(state);
    state = next;
    return result;
  });
  mocks.provisionar.mockResolvedValue({ activationToken: 'ativacao-de-teste' });
  mocks.whatsapp.mockResolvedValue({ situacao: 'enviada' });
  mocks.email.mockResolvedValue({ situacao: 'enviada' });
});

function atualizar(body: Record<string, unknown>) {
  return PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'psi' }) });
}

it('dispara um único convite enquanto duas aprovações e outra edição concorrem com a entrega', async () => {
  const respostas = await Promise.all([
    atualizar({ status: 'APROVADO' }), atualizar({ status: 'APROVADO' }), atualizar({ minibio: 'Perfil atualizado' }),
  ]);
  expect(respostas.map((resposta) => resposta.status)).toEqual([200, 200, 200]);
  expect(mocks.provisionar).toHaveBeenCalledTimes(1);
  expect(mocks.whatsapp).toHaveBeenCalledTimes(1);
  expect(mocks.email).toHaveBeenCalledTimes(1);
  const [, link, tentativa] = mocks.whatsapp.mock.calls[0];
  expect(tentativa).toBe('aprovacao');
  expect(mocks.email.mock.calls[0].slice(2, 4)).toEqual([link, tentativa]);
  expect(state.cadastrosPsicologos[0].minibio).toBe('Perfil atualizado');
});
