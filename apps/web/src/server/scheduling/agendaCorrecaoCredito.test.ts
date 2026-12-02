import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('./agendaReagendamentoEffects', () => ({ concluirReagendamento: vi.fn(async () => {}) }));

const { connection } = vi.hoisted(() => ({
  connection: {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn<(sql: string, values?: unknown[]) => Promise<[Record<string, unknown>[], unknown[]]>>(async () => [[], []]),
    execute: vi.fn<(sql: string, values?: unknown[]) => Promise<[{ affectedRows: number }, unknown[]]>>(async () => [{ affectedRows: 1 }, []]),
  },
}));

vi.mock('@/server/oci/runtime', () => ({
  isMysqlConfigured: () => true,
  getMysqlPool: () => ({ getConnection: async () => connection }),
}));
vi.mock('@/server/persistence/mysql/mappers', async (original) => ({
  ...await original<typeof import('@/server/persistence/mysql/mappers')>(),
  instituicaoId: () => 'inst-1',
  toSqlTimestamp: (value: string) => value,
  rowId: (prefix: string, ref: string) => `${prefix}:${ref}`,
}));

import { updateAppointmentDetails } from './agendaRepository';
import { creditoEmpresarialDevido } from './creditoCorrecaoAdministrativa';

const SESSAO_CONVENIADA = {
  id: 'apt-1', ref_core: 'apt-ref-1', profissional_id: 'pro-1', status: 'realizado',
  inicio: '2026-11-25T20:50:00Z', fim: '2026-11-25T21:40:00Z', duracao_min: 50, versao: 3,
  modalidade: 'online', servico_key: 'PSICOTERAPIA', sessao_clinica_ref: 'sessao-1', realizado_em: '2026-11-25T21:41:00Z',
  valor_centavos: 10000, paciente_ref: 'pac-1', convenio_ref: 'conv-1', custeado_pela_empresa: 1,
  custeio_convenio_ref: 'conv-1', valor_sessao_contrato_centavos: 10000,
};
const CREDITO = { id: 'cred-1', credito_centavos: 7000, cobranca_ref: 'cob-empresa-1', sessao_ref: 'sessao-1', paciente_ref: 'pac-1', profissional_ref: 'pro-1' };
const GESTAO = { permitirCorrecaoAdministrativa: true, permitirHorarioPassado: true, registrarAlteracaoGestao: { usuarioRef: 'usr-gestao', nome: 'Gestão' } };

function banco(cenario: { sessao?: Record<string, unknown>; cobrancas?: Record<string, unknown>[]; credito?: typeof CREDITO | null;
  ajustes?: number; empresaAtiva?: number | null }) {
  connection.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM clinica_agendamentos a\n         JOIN clinica_profissionais')) return [[{ ...SESSAO_CONVENIADA, ...cenario.sessao }], []];
    if (sql.includes('LEFT JOIN financeiro_checkouts_asaas')) return [cenario.cobrancas ?? [], []];
    if (sql.includes("origem = 'company_session'")) return [cenario.credito === null ? [] : [cenario.credito ?? CREDITO], []];
    if (sql.includes('AS ajustes')) return [[{ ajustes: cenario.ajustes ?? 0 }], []];
    if (sql.includes('AS valor_empresa_ativa')) return [cenario.empresaAtiva == null ? [] : [{ valor_empresa_ativa: cenario.empresaAtiva }], []];
    if (sql.includes('AS mesmo_ciclo')) return [[{ convenio_ref: 'conv-1', mesmo_ciclo: 1 }], []];
    if (sql.includes('AS disponivel')) return [[{ disponivel: 1 }], []];
    return [[], []];
  });
}

function ajustesGravados() {
  return connection.execute.mock.calls.filter(([sql]) => sql.includes('INSERT INTO financeiro_creditos_educacionais'));
}

describe('crédito de convênio na correção administrativa (AGD-08, §§ 7.07 e 13.02)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('o crédito devido é 70% da cobrança ativa da empresa, ou zero sem ela', () => {
    expect(creditoEmpresarialDevido(10000)).toBe(7000);
    expect(creditoEmpresarialDevido(8000)).toBe(5600);
    expect(creditoEmpresarialDevido(null)).toBe(0);
  });

  it('pagador Empresa → Paciente estorna o crédito do convênio por ajuste, preservando o original', async () => {
    banco({ cobrancas: [{ ref_core: 'cob-empresa-1', status: 'pending', valor_centavos: 10000, convenio_ref: 'conv-1' }], empresaAtiva: null });
    expect(await updateAppointmentDetails('org-1', 'pro-1', 'apt-1', { custeadoPelaEmpresa: false }, GESTAO)).toBe('ok');
    const [[, valores]] = ajustesGravados();
    expect(valores).toEqual(expect.arrayContaining([-7000, 'cred-1', 'usr-gestao', 'cob-empresa-1', 'sessao-1', 'pac-1', 'pro-1']));
    expect(valores!.find((v) => typeof v === 'string' && v.includes('Paciente'))).toBeDefined();
    expect(connection.commit).toHaveBeenCalled();
  });

  it('pagador Paciente → Empresa devolve o crédito do convênio sem duplicar', async () => {
    banco({ sessao: { custeado_pela_empresa: 0, custeio_convenio_ref: null }, cobrancas: [{ ref_core: 'cob-pac-1', status: 'pending', valor_centavos: 10000, convenio_ref: null }],
      ajustes: -7000, empresaAtiva: 10000 });
    expect(await updateAppointmentDetails('org-1', 'pro-1', 'apt-1', { custeadoPelaEmpresa: true }, GESTAO)).toBe('ok');
    const gravados = ajustesGravados();
    expect(gravados).toHaveLength(1);
    expect(gravados[0][1]).toEqual(expect.arrayContaining([7000, 'cred-1']));
  });

  it('corrigir o valor da sessão conveniada ajusta o crédito para 70% do novo valor', async () => {
    banco({ cobrancas: [{ ref_core: 'cob-empresa-1', status: 'pending', valor_centavos: 10000, convenio_ref: 'conv-1' }], empresaAtiva: 8000 });
    expect(await updateAppointmentDetails('org-1', 'pro-1', 'apt-1', { valorCentavos: 8000 }, GESTAO)).toBe('ok');
    expect(ajustesGravados()[0][1]).toEqual(expect.arrayContaining([-1400, 'cred-1']));
  });

  it('não grava ajuste quando o crédito já corresponde à cobrança da empresa', async () => {
    banco({ cobrancas: [{ ref_core: 'cob-empresa-1', status: 'pending', valor_centavos: 10000, convenio_ref: 'conv-1' }], empresaAtiva: 10000 });
    expect(await updateAppointmentDetails('org-1', 'pro-1', 'apt-1', { valorCentavos: 10000 }, GESTAO)).toBe('ok');
    expect(ajustesGravados()).toHaveLength(0);
  });

  it('sessão sem crédito de convênio não recebe ajuste', async () => {
    banco({ sessao: { custeado_pela_empresa: 0, convenio_ref: null, custeio_convenio_ref: null }, credito: null,
      cobrancas: [{ ref_core: 'cob-pac-1', status: 'pending', valor_centavos: 13000, convenio_ref: null }] });
    expect(await updateAppointmentDetails('org-1', 'pro-1', 'apt-1', { valorCentavos: 12000 }, GESTAO)).toBe('ok');
    expect(ajustesGravados()).toHaveLength(0);
  });
});
