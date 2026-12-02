import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySnapshot, type CadastroPsicologoRecord, type TriagemPacienteRecord } from '@/server/application/persistence';
import { alocarLeadEscolhido } from '@/server/application/viverMaisRodizio';
import { profissionalCompativelNaVitrine } from '@/lib/vitrineMatching';
import type { PsicologoVitrineItem } from '@/components/vitrineCarrossel';

vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/server/persistence/captureRepository', () => ({
  getCaptureRepository: () => ({ read: mocks.read }),
  captureStateAsSnapshot: (state: unknown) => state,
}));
import { GET } from './route';

const agora = new Date('2026-10-16T12:00:00Z');
const psi: CadastroPsicologoRecord = {
  id: 'psi-1', nomeCompleto: 'Profissional teste', crp: '00/00000',
  whatsapp: '11999999999', email: 'teste@example.com', status: 'APROVADO',
  criadoEm: agora.toISOString(), turnosDisponiveis: ['MATUTINO'],
  modalidadesAtendidas: ['SOCIAL'], servicosHabilitados: ['PSICOTERAPIA'],
  publicoAlvo: ['Homens', 'Mulheres'], necessidadesAtendidas: ['Ansiedade'],
};
const lead: TriagemPacienteRecord = {
  id: 'lead-1', protocolo: 'TESTE', nomePaciente: 'Paciente teste',
  telefone: psi.whatsapp, email: psi.email, convenioSelecionado: 'Nenhum', origem: 'Whatsapp',
  turno: 'MANHA', modalidade: 'SOCIAL', servicoKey: 'PSICOTERAPIA',
  paraQuemE: 'Homem', status: 'PENDENTE_ATRIBUICAO', criadoEm: agora.toISOString(),
};
afterEach(() => vi.useRealTimers());

describe('compatibilidade da vitrine com o envio da escolha direta', () => {
  it('usa a autorização da clínica mesmo em cadastros com a antiga pendência de confirmação', async () => {
    const snapshot = { ...emptySnapshot(), cadastrosPsicologos: [{ ...psi, reconfiguracaoAtendimentoPendente: true }],
      triagensPacientes: [lead] };
    mocks.read.mockResolvedValue(snapshot);
    expect((await (await GET()).json()).data).toMatchObject([{ id: psi.id, disponivelParaNovosPacientes: true }]);
    expect(alocarLeadEscolhido(snapshot, lead, psi.id, agora).psicologo?.id).toBe(psi.id);
  });

  it('não publica a acessibilidade pessoal na vitrine', async () => {
    mocks.read.mockResolvedValue({ ...emptySnapshot(), cadastrosPsicologos: [{ ...psi,
      acessibilidade: { necessita: true, descricao: 'Recurso de acessibilidade fictício.' },
    }] });
    const { data } = await (await GET()).json();
    expect(data).toHaveLength(1);
    expect(data[0]).not.toHaveProperty('acessibilidade');
    expect(JSON.stringify(data)).not.toContain('Recurso de acessibilidade fictício.');
  });
  it('publica o perfil visível em pausa e omite o perfil oculto que continua na fila', async () => {
    mocks.read.mockResolvedValue({ ...emptySnapshot(), cadastrosPsicologos: [
      { ...psi, exibirNaVitrine: true, pausadoNoRodizio: true },
      { ...psi, id: 'oculto', exibirNaVitrine: false, pausadoNoRodizio: false },
    ] });

    const { data } = await (await GET()).json();
    expect(data).toMatchObject([{ id: psi.id, disponivelParaNovosPacientes: false }]);
  });
  const casos: [string, Partial<CadastroPsicologoRecord>, Partial<TriagemPacienteRecord>, boolean][] = [
    ['mesmo telefone e email do profissional', {}, {}, true],
    ['nenhum serviço homologado', { servicosHabilitados: [] }, {}, false],
    ['modalidade não cadastrada', { modalidadesAtendidas: [] }, {}, false],
    ['modalidade incompatível', { modalidadesAtendidas: ['PARTICULAR'] }, {}, false],
    ['turnos legados e múltiplos', {}, { turno: 'TARDE,MANHA' }, true],
    ['turno incompatível', {}, { turno: 'NOITE' }, false],
    ['público incompatível', {}, { paraQuemE: 'Criança' }, false],
    ['Mulher adulta × Criança e Homens', { publicoAlvo: ['Criança', 'Homens'] }, { paraQuemE: 'Mulher adulta' }, false],
    ['Homem adulto × Criança e Homens', { publicoAlvo: ['Criança', 'Homens'] }, { paraQuemE: 'Homem adulto' }, true],
    ['Criança × Criança e Homens', { publicoAlvo: ['Criança', 'Homens'] }, { paraQuemE: 'Criança' }, true],
    ['Mulher adulta × Mulheres', { publicoAlvo: ['Mulheres'] }, { paraQuemE: 'Mulher adulta' }, true],
    ['Pessoa idosa × Idoso', { publicoAlvo: ['Idoso'] }, { paraQuemE: 'Pessoa idosa' }, true],
    ['Individual sem dados × Homens', { publicoAlvo: ['Homens'] }, { paraQuemE: 'Individual' }, false],
    ['Infantil × Criança', { publicoAlvo: ['Criança'] }, { paraQuemE: 'Infantil' }, true],
    ['Individual × Casais', { publicoAlvo: ['Casais'] }, { paraQuemE: 'Individual' }, false],
    ['Individual × Família', { publicoAlvo: ['Família'] }, { paraQuemE: 'Individual' }, false],
    ['Individual × Criança', { publicoAlvo: ['Criança'] }, { paraQuemE: 'Individual' }, false],
    ['Individual × Adolescente', { publicoAlvo: ['Adolescente'] }, { paraQuemE: 'Individual' }, false],
    ['Individual × Grupo', { publicoAlvo: ['Grupo'] }, { paraQuemE: 'Individual' }, false],
    ['Casal × Casais', { publicoAlvo: ['Casais'] }, { servicoKey: 'PSICOTERAPIA_CASAL', paraQuemE: 'Casal' }, true],
    ['avaliação e público compatíveis', { servicosHabilitados: ['AVALIACAO'], publicoAlvo: ['Mulheres'] }, { servicoKey: 'AVALIACAO', paraQuemE: 'Mulher adulta' }, true],
    ['avaliação com serviço incompatível', { servicosHabilitados: ['PSICOTERAPIA'], publicoAlvo: ['Mulheres'] }, { servicoKey: 'AVALIACAO', paraQuemE: 'Mulher adulta' }, false],
    ['avaliação com público incompatível', { servicosHabilitados: ['AVALIACAO'], publicoAlvo: ['Casais'] }, { servicoKey: 'AVALIACAO', paraQuemE: 'Mulher adulta' }, false],
    ['necessidade incompatível', {}, { necessidadesPaciente: ['Luto'] }, false],
    ['necessidade compatível', {}, { necessidadesPaciente: ['Ansiedade'] }, true],
    ['psicoterapia habilita casal', { publicoAlvo: ['Casais'] }, { servicoKey: 'PSICOTERAPIA_CASAL', paraQuemE: 'Casal' }, true],
    ['pausa manual', { pausadoNoRodizio: true }, {}, false],
    ['contagem desatualizada recalculada', { pacientesAtivosCount: 100 }, {}, true],
    ['ausência vigente', { ausenciasAgenda: [{ inicio: '2026-10-15T00:00:00Z', fim: '2026-10-17T00:00:00Z', motivo: 'Férias', criadoEm: agora.toISOString() }] }, {}, false],
  ];
  it.each(casos)('%s', async (_nome, cadastro, demanda, esperado) => {
    vi.useFakeTimers();
    vi.setSystemTime(agora);
    const paciente = { ...lead, ...demanda };
    const snapshot = { ...emptySnapshot(), cadastrosPsicologos: [{ ...psi, ...cadastro }], triagensPacientes: [paciente] };
    mocks.read.mockResolvedValue(snapshot);
    const response = await GET();
    expect(response.status).toBe(200);
    const { data } = await response.json() as { data: PsicologoVitrineItem[] };
    expect(profissionalCompativelNaVitrine(data[0], {
      turno: paciente.turno, modalidade: paciente.modalidade!, servicoKey: paciente.servicoKey!,
      paraQuemE: paciente.paraQuemE, necessidadesPaciente: paciente.necessidadesPaciente,
    })).toBe(esperado);
    expect(Boolean(alocarLeadEscolhido(snapshot, paciente, psi.id, agora).psicologo)).toBe(esperado);
  });

  it('indisponibiliza quando pacientes confirmados atingem a capacidade', async () => {
    mocks.read.mockResolvedValue({ ...emptySnapshot(), cadastrosPsicologos: [{ ...psi, limitePacientesAtivos: 1 }],
      triagensPacientes: [{ ...lead, status: 'CONTATO_CONFIRMADO', psicologoAlocadoId: psi.id }],
    });
    const { data } = await (await GET()).json();
    expect(data[0].disponivelParaNovosPacientes).toBe(false);
  });
});
