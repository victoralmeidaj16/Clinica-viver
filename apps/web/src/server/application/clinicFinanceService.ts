import { prazoSolicitadoSql } from '@/server/payments/sessionChargeDueQueue';
import { lerResponsavelFinanceiro, type ResponsavelFinanceiro } from '@/lib/responsavelFinanceiro';
import { responsavelFinanceiroDisponivel } from '@/server/persistence/mysql/responsavelFinanceiroSql';
import {
  assertStaffAuthorized,
  avaliarBaseFiscalAtendimento,
  competenciaNfseDoAtendimento,
  dividirSplit7030Centavos,
  deriveChargeStatus,
  generateFinancialReports,
  isFinancialEventInPeriod,
  listEducationalCreditLines,
  reconcileSessionReceivables,
  type ChargeStatus,
  type FinancialCharge,
  type FinancialFilter,
  type FinancialLedger,
  type PaymentMethod,
} from '@thats-life/core';
import type { RequestContext } from './context';
import { getApplicationStore } from './store';
import { getCaptureRepository } from '@/server/persistence/captureRepository';
import { statusCertificadoNfse, type StatusCertificadoNfse } from '@/server/fiscal/certificadoNfse';
import { PRESTADOR_NFSE, SERVICO_NFSE } from '@/server/fiscal/prestador';
import { ambienteNfse, type AmbienteNfse } from '@/server/fiscal/sefinNacional';
import { NfseRepository, type StatusEmissaoNfse } from '@/server/fiscal/nfseRepository';
import { isMysqlConfigured } from '@/server/oci/runtime';
import { getMysqlPool } from '@/server/oci/runtime';
import { caixaDosContratos } from '@/server/persistence/mysql/clinicContractFinance';
import { custeioDoAgendamentoSql } from '@/server/persistence/mysql/custeioSql';
import { quitadaPelaEmpresa } from '@/lib/convenioBilling';
import { fromSqlTimestamp, instituicaoId } from '@/server/persistence/mysql/mappers';
import type { RowDataPacket } from 'mysql2/promise';
import type { PatientContactCapable, PatientRegistrationCapable } from '@/server/persistence/mysql/identityRepository';
import { ApplicationError } from './http';
import { descricaoFiscalDaSessao } from '@/lib/sessionReference';
import { normalizarEmailPaciente } from '@/server/fiscal/nfseEmail';
import { rotuloFormaPagamento } from '@/lib/modalidadesPagamento';

/**
 * Financeiro da clínica — o outro lado do extrato que o psicólogo vê.
 *
 * `financialService` devolve o pacote genérico do motor financeiro, em
 * identificadores e sem a divisão 70/30. A gestão não lê identificadores: lê
 * nomes, e precisa saber quanto do que entrou é receita da clínica e quanto é
 * crédito de abatimento do aluno. É essa tradução que mora aqui.
 *
 * O split incide sobre o **recebido líquido** (pagamentos confirmados menos
 * estornos), nunca sobre o faturado. Dividir uma cobrança em aberto criaria um
 * crédito que ainda não existe, e o psicólogo cobraria por ele.
 */

export interface AtendimentoFinanceiroClinica {
  chargeId: string;
  patientId: string;
  sessionId: string;
  pacienteNome: string;
  psicologoId: string;
  psicologoNome: string;
  vencimentoEm: string;
  prazoSolicitado?: string;
  status: ChargeStatus;
  valorLiquidoCents: number;
  recebidoCents: number;
  emAbertoCents: number;
  creditoPsicologoCents: number;
  receitaClinicaCents: number;
  nfseStatus: StatusEmissaoNfse | 'none';
  nfseNumero?: string;
  convenioNome?: string;
  custeadoPelaEmpresa: boolean;
  /** Fatura PJ que agrupou a cobrança; é nela que sai a nota da empresa. */
  faturaConvenioId?: string;
  formaPagamento?: PaymentMethod;
}

export interface ConsolidadoPsicologo {
  psicologoId: string;
  psicologoNome: string;
  atendimentos: number;
  faturadoCents: number;
  recebidoCents: number;
  emAbertoCents: number;
  creditoPsicologoCents: number;
  receitaClinicaCents: number;
}

export interface ResumoFinanceiroClinica {
  atendimentos: number;
  liquidados: number;
  vencidos: number;
  faturadoCents: number;
  recebidoCents: number;
  emAbertoCents: number;
  vencidoCents: number;
  inadimplencia: number;
  creditoPsicologosCents: number;
  receitaClinicaCents: number;
  /** Taxas do provedor no período; a clínica absorve e o crédito segue no bruto (§ 9.04). */
  taxasPagamentoCents: number;
  receitaClinicaLiquidaCents: number;
  provisionadoConvenioCents: number;
}

export interface PanoramaFinanceiroClinica {
  periodo: { inicio?: string; fim?: string };
  geradoEm: string;
  resumo: ResumoFinanceiroClinica;
  atendimentos: readonly AtendimentoFinanceiroClinica[];
  porPsicologo: readonly ConsolidadoPsicologo[];
}

/**
 * Caixa e receita do período, incluindo estornos de pagamentos feitos em meses
 * anteriores. O crédito educacional vem da regra única do domínio, a mesma do
 * extrato do psicólogo: a sessão custeada por empresa gera crédito no mês da
 * confirmação, e a quitação do boleto só movimenta caixa e receita.
 */
function recebimentosNoPeriodo(ledger: FinancialLedger, filter: FinancialFilter, creditos: ReturnType<typeof listEducationalCreditLines>) {
  const porCobranca = new Map<string, Pick<AtendimentoFinanceiroClinica, 'recebidoCents' | 'creditoPsicologoCents' | 'receitaClinicaCents'>>();
  const estornos = new Map<string, { anteriores: number; noPeriodo: number }>();
  const inicio = filter.startDate ? Date.parse(filter.startDate) : undefined;
  for (const refund of ledger.refunds) {
    const total = estornos.get(refund.paymentId) ?? { anteriores: 0, noPeriodo: 0 };
    if (isFinancialEventInPeriod(refund.refundedAt, filter)) total.noPeriodo += refund.amountCents;
    else if (inicio !== undefined && Date.parse(refund.refundedAt) < inicio) total.anteriores += refund.amountCents;
    estornos.set(refund.paymentId, total);
  }
  for (const payment of ledger.payments) {
    if (payment.status !== 'confirmed') continue;
    const entrou = isFinancialEventInPeriod(payment.receivedAt, filter);
    const estorno = estornos.get(payment.id);
    if (!entrou && !estorno?.noPeriodo) continue;
    const total = porCobranca.get(payment.chargeId) ?? { recebidoCents: 0, creditoPsicologoCents: 0, receitaClinicaCents: 0 };
    if (entrou) {
      total.recebidoCents += payment.amountCents;
      total.receitaClinicaCents += dividirSplit7030Centavos(payment.amountCents).receitaClinicaCents;
    }
    if (estorno?.noPeriodo) {
      // O estorno afeta o caixa e a receita da clínica. O crédito educacional só muda por decisão da Gestão.
      const antes = Math.max(0, payment.amountCents - estorno.anteriores);
      const depois = Math.max(0, antes - estorno.noPeriodo);
      total.recebidoCents -= estorno.noPeriodo;
      total.receitaClinicaCents += dividirSplit7030Centavos(depois).receitaClinicaCents
        - dividirSplit7030Centavos(antes).receitaClinicaCents;
    }
    porCobranca.set(payment.chargeId, total);
  }
  for (const linha of creditos) {
    const total = porCobranca.get(linha.chargeId) ?? { recebidoCents: 0, creditoPsicologoCents: 0, receitaClinicaCents: 0 };
    total.creditoPsicologoCents += linha.creditCents;
    porCobranca.set(linha.chargeId, total);
  }
  return porCobranca;
}

async function resolverNomes(
  organizationId: string,
  patientIds: ReadonlySet<string>,
  professionalIds: ReadonlySet<string>
) {
  const store = getApplicationStore();

  const [pacientes, perfis] = await Promise.all([
    Promise.all([...patientIds].map((id) => store.identities.getPatient(organizationId, id))),
    Promise.all([...professionalIds].map((id) => store.identities.getProfessional(organizationId, id))),
  ]);

  return {
    pacientes: new Map(
      pacientes
        .filter((paciente): paciente is NonNullable<typeof paciente> => paciente !== null)
        .map((paciente) => [paciente.id, paciente.displayName])
    ),
    psicologos: new Map(
      perfis
        .filter((perfil): perfil is NonNullable<typeof perfil> => perfil !== null)
        .map((perfil) => [perfil.id, perfil.displayName])
    ),
  };
}

async function metadadosConvenios(organizationId: string, chargeIds: readonly string[]) {
  if (!isMysqlConfigured() || chargeIds.length === 0) {
    return new Map<string, { nome?: string; custeado: boolean; faturaId?: string; contratual?: boolean; situacaoFatura?: string; prazoSolicitado?: string }>();
  }
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    // A cobrança sozinha não diz quem paga: com cota personalizada, duas sessões
    // do mesmo paciente têm pagadores diferentes. Por isso o custeio vem da
    // sessão que originou a cobrança, e o vínculo do paciente só responde
    // enquanto aquela sessão ainda não foi decidida.
    `SELECT fc.ref_core, conv.nome, fc.fatura_convenio_ref, f.composicao_contratual IS NOT NULL AS contratual, f.status AS situacao_fatura,
            ${prazoSolicitadoSql('fc.instituicao_id','COALESCE(ag.id,fc.id)')} AS solicitado,
            ${custeioDoAgendamentoSql({ agendamento: 'ag', paciente: 'p', convenio: 'conv' })} AS custeado
       FROM financeiro_cobrancas fc
       JOIN clinica_pacientes p ON p.instituicao_id = fc.instituicao_id AND p.ref_core = fc.paciente_ref
       LEFT JOIN financeiro_faturas_convenio f ON f.instituicao_id=fc.instituicao_id AND f.organizacao_ref=fc.organizacao_ref AND f.ref_core=fc.fatura_convenio_ref
       LEFT JOIN clinica_agendamentos ag ON ag.instituicao_id = fc.instituicao_id
        AND fc.sessao_ref IN (ag.ref_core, ag.sessao_clinica_ref)
       LEFT JOIN clinica_convenios conv ON conv.instituicao_id = fc.instituicao_id
        AND conv.organizacao_ref = fc.organizacao_ref AND conv.ref_core = COALESCE(fc.convenio_ref, p.convenio_ref)
      WHERE fc.instituicao_id = ? AND fc.organizacao_ref = ? AND fc.ref_core IN (?)`,
    [instituicaoId(), organizationId, [...chargeIds]]
  );
  return new Map(rows.map((row) => [String(row.ref_core), {
    nome: row.nome ? String(row.nome) : undefined, custeado: Boolean(row.custeado),
    prazoSolicitado:fromSqlTimestamp(row.solicitado), contratual:Boolean(row.contratual), situacaoFatura:row.situacao_fatura, faturaId: row.fatura_convenio_ref ? String(row.fatura_convenio_ref) : undefined,
  }]));
}

export async function getClinicFinanceOverview(
  context: RequestContext,
  filter: FinancialFilter = {}
): Promise<PanoramaFinanceiroClinica> {
  const store = getApplicationStore();
  const { organizationId } = context.actor;

  assertStaffAuthorized(context.actor, 'billing.read', { organizationId });

  const ledger = await store.financial.getLedger({ organizationId });
  const bundle = generateFinancialReports(
    ledger,
    { organizationId, startDate: filter.startDate, endDate: filter.endDate },
    new Date().toISOString()
  );

  const issuedChargeIds = new Set(bundle.receivables.map((item) => item.chargeId));
  // O consolidado segue o resumo: cobrança cancelada aparece na lista, mas não conta como atendimento nem faturamento.
  const activeChargeIds = new Set(bundle.receivables
    .filter((item) => item.reconciliationStatus !== 'cancelled').map((item) => item.chargeId));
  const creditos = store.financial.listPersistedCredits ? await store.financial.listPersistedCredits(organizationId, filter) : listEducationalCreditLines(ledger, filter);
  const receivedByCharge = recebimentosNoPeriodo(ledger, filter, creditos);
  // Exibe também cobranças antigas que movimentaram caixa no mês selecionado.
  const receivables = reconcileSessionReceivables(ledger)
    .filter((item) => issuedChargeIds.has(item.chargeId) || receivedByCharge.has(item.chargeId));
  const chargeIds = receivables.map((item) => item.chargeId);
  const patientIds = new Set(receivables.map((item) => item.patientId));
  const professionalIds = new Set(receivables.map((item) => item.professionalId));
  const formasPagamento = new Map(ledger.charges.map((charge) => [charge.id, charge.paymentMethod]));
  const [nomes, emissoes, convenios] = await Promise.all([
    resolverNomes(organizationId, patientIds, professionalIds),
    isMysqlConfigured() ? new NfseRepository().porCobrancas(organizationId, chargeIds) : Promise.resolve(new Map()),
    metadadosConvenios(organizationId, chargeIds),
  ]);

  const caixa = isMysqlConfigured() ? await caixaDosContratos(organizationId,filter,bundle.summary.generatedAt)
    : { recebido:0,receita:0,faturado:0,aberto:0,vencido:0 };
  const vinculadas = bundle.receivables.filter(r => convenios.get(r.chargeId)?.contratual);
  const faturadoCents = bundle.summary.netBilledCents + caixa.faturado - vinculadas.reduce((n,r) => n+r.netAmountCents,0);
  const aberto = bundle.summary.outstandingCents + caixa.aberto - vinculadas.reduce((n,r) => n+r.outstandingAmountCents,0);
  const vencido = bundle.summary.overdueCents + caixa.vencido - vinculadas.reduce((n,r) => n+(r.chargeStatus==='overdue' ? r.outstandingAmountCents : 0),0);
  const atendimentos = receivables.map((receivable): AtendimentoFinanceiroClinica => {
    const { recebidoCents, creditoPsicologoCents, receitaClinicaCents } = receivedByCharge.get(receivable.chargeId)
      ?? { recebidoCents: 0, creditoPsicologoCents: 0, receitaClinicaCents: 0 };

    return {
      chargeId: receivable.chargeId,
      patientId: receivable.patientId,
      sessionId: receivable.sessionId,
      // O identificador é o último recurso, não um espaço em branco: uma linha
      // sem nome ainda é dinheiro que a gestão precisa conseguir rastrear.
      pacienteNome: nomes.pacientes.get(receivable.patientId) ?? receivable.patientId,
      psicologoId: receivable.professionalId,
      psicologoNome: nomes.psicologos.get(receivable.professionalId) ?? receivable.professionalId,
      vencimentoEm: receivable.dueAt,
      prazoSolicitado: convenios.get(receivable.chargeId)?.prazoSolicitado,
      status: convenios.get(receivable.chargeId)?.contratual ? (convenios.get(receivable.chargeId)?.situacaoFatura === 'paga' ? 'paid' : 'pending') : deriveChargeStatus(receivable, bundle.summary.generatedAt),
      valorLiquidoCents: receivable.netAmountCents,
      recebidoCents,
      emAbertoCents: convenios.get(receivable.chargeId)?.contratual ? 0 : receivable.outstandingAmountCents,
      creditoPsicologoCents,
      receitaClinicaCents,
      nfseStatus: emissoes.get(receivable.chargeId)?.status ?? 'none',
      nfseNumero: emissoes.get(receivable.chargeId)?.numeroNfse,
      convenioNome: convenios.get(receivable.chargeId)?.nome,
      custeadoPelaEmpresa: convenios.get(receivable.chargeId)?.custeado ?? false,
      faturaConvenioId: convenios.get(receivable.chargeId)?.faturaId,
      formaPagamento: formasPagamento.get(receivable.chargeId),
    };
  });

  const porPsicologo = [...
    atendimentos
      .reduce((acumulado, item) => {
        const atual = acumulado.get(item.psicologoId) ?? {
          psicologoId: item.psicologoId,
          psicologoNome: item.psicologoNome,
          atendimentos: 0,
          faturadoCents: 0,
          recebidoCents: 0,
          emAbertoCents: 0,
          creditoPsicologoCents: 0,
          receitaClinicaCents: 0,
        };

        acumulado.set(item.psicologoId, {
          ...atual,
          atendimentos: atual.atendimentos + (activeChargeIds.has(item.chargeId) ? 1 : 0),
          faturadoCents: atual.faturadoCents + (activeChargeIds.has(item.chargeId) ? item.valorLiquidoCents : 0),
          recebidoCents: atual.recebidoCents + item.recebidoCents,
          emAbertoCents: atual.emAbertoCents + (activeChargeIds.has(item.chargeId) ? item.emAbertoCents : 0),
          creditoPsicologoCents: atual.creditoPsicologoCents + item.creditoPsicologoCents,
          receitaClinicaCents: atual.receitaClinicaCents + item.receitaClinicaCents,
        });
        return acumulado;
      }, new Map<string, ConsolidadoPsicologo>())
      .values(),
  ].sort((esquerda, direita) => direita.recebidoCents - esquerda.recebidoCents);

  const somar = (selecionar: (item: AtendimentoFinanceiroClinica) => number) =>
    atendimentos.reduce((total, item) => total + selecionar(item), 0);

  const recebidoCents = somar((item) => item.recebidoCents) + caixa.recebido;
  const receitaClinicaCents = somar((item) => item.receitaClinicaCents) + caixa.receita;
  const taxasPagamentoCents = bundle.summary.feesCents;

  return {
    periodo: { inicio: filter.startDate, fim: filter.endDate },
    geradoEm: bundle.summary.generatedAt,
    resumo: {
      atendimentos: bundle.summary.chargeCount,
      liquidados: bundle.summary.settledChargeCount,
      vencidos: bundle.summary.overdueChargeCount,
      faturadoCents,
      recebidoCents,
      emAbertoCents: aberto,
      vencidoCents: vencido,
      inadimplencia: vinculadas.length || caixa.faturado ? (faturadoCents ? vencido / faturadoCents : 0) : bundle.summary.delinquencyRate,
      creditoPsicologosCents: somar((item) => item.creditoPsicologoCents),
      receitaClinicaCents,
      taxasPagamentoCents,
      receitaClinicaLiquidaCents: receitaClinicaCents - taxasPagamentoCents,
      provisionadoConvenioCents: caixa.aberto + somar((item) => item.custeadoPelaEmpresa && issuedChargeIds.has(item.chargeId) ? item.emAbertoCents : 0),
    },
    atendimentos,
    porPsicologo,
  };
}

// A identidade fiscal vem de `server/fiscal/prestador`: é o mesmo CNPJ que
// precisa bater com o titular do certificado A1, e mantê-lo em dois lugares
// era exatamente como as telas passaram a divergir.
const CONFIGURACAO_FISCAL_VIVER_MAIS = {
  ...SERVICO_NFSE,
  municipioPrestacao: PRESTADOR_NFSE.municipio,
  ufPrestacao: PRESTADOR_NFSE.uf,
  inscricaoMunicipal: PRESTADOR_NFSE.inscricaoMunicipal,
  cnpjPrestador: PRESTADOR_NFSE.cnpj,
} as const;

export interface PreviaNfse {
  chargeId: string;
  /** `pacienteRef` é o que a tela usa para gravar o CPF que estiver faltando. */
  paciente: { ref: string; nome: string; cpf?: string; email?: string };
  competencia: string;
  descricaoServico: string;
  valorCents: number;
  servico: typeof CONFIGURACAO_FISCAL_VIVER_MAIS;
  camposPendentes: readonly string[];
  integracaoConfigurada: boolean;
  ambiente: AmbienteNfse;
  /** Estado do certificado A1 — sem chave nem senha, só o diagnóstico. */
  certificado: StatusCertificadoNfse;
}

/**
 * O adaptador em uso sabe ler contato de paciente? Em modo demonstração não
 * sabe, e a prévia segue com o que a triagem tiver.
 */
function contactSource(valor: unknown): PatientContactCapable | null {
  const candidato = valor as Partial<PatientContactCapable>;
  return typeof candidato.listPatientContacts === 'function' ? (candidato as PatientContactCapable) : null;
}

function registrationSource(valor: unknown): PatientRegistrationCapable | null {
  const candidato = valor as Partial<PatientRegistrationCapable>;
  return typeof candidato.getPatientRegistration === 'function' ? (candidato as PatientRegistrationCapable) : null;
}

async function leadFiscalDoPaciente(
  organizationId: string,
  patientId: string
): Promise<{ nomePaciente?: string; cpf?: string; email?: string; responsavelFinanceiro?: ResponsavelFinanceiro } | undefined> {
  if (isMysqlConfigured()) {
    const comResponsavel = await responsavelFinanceiroDisponivel(getMysqlPool());
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT nome_paciente, cpf, email${comResponsavel ? ', responsavel_financeiro' : ''} FROM clinica_triagens_pacientes
        WHERE instituicao_id = ? AND organizacao_ref = ? AND paciente_ref = ?
        ORDER BY criado_em DESC LIMIT 1`,
      [instituicaoId(), organizationId, patientId]
    );
    const row = rows[0];
    const responsavel = lerResponsavelFinanceiro(row?.responsavel_financeiro);
    return row ? {
      nomePaciente: row.nome_paciente ? String(row.nome_paciente) : undefined,
      cpf: row.cpf ? String(row.cpf) : undefined,
      email: row.email ? String(row.email) : undefined,
      ...(responsavel ? { responsavelFinanceiro: responsavel } : {}),
    } : undefined;
  }
  const state = await getCaptureRepository().read();
  return state.triagensPacientes.find((item) => item.pacienteRef === patientId);
}

/** Emissão fiscal é uma atribuição da administração, não de billing em geral. */
export function exigirAdminFiscal(
  context: RequestContext,
  mensagem = 'A emissão de NFS-e é exclusiva do perfil administrador.'
) {
  const eAdmin = context.actor.roles.some((role) => role === 'owner' || role === 'admin');
  if (!eAdmin) {
    throw new ApplicationError('FORBIDDEN', mensagem, 403);
  }
}

/**
 * Resolve o fato gerador da cobrança.
 *
 * A cobrança informa quando foi criada; a NFS-e precisa de quando o serviço
 * foi prestado. Primeiro procuramos a sessão clínica, depois o agendamento
 * concluído (inclusive o que aponta para a sessão clínica). Referências
 * sintéticas de links antigos não viram competência por aproximação: emitir
 * no dia errado é pior do que pedir a correção do vínculo.
 */
export async function competenciaFiscalDaCobranca(
  organizationId: string,
  charge: FinancialCharge
): Promise<{ competencia: string; inicioAtendimento: string }> {
  const store = getApplicationStore();
  const sessao = await store.sessions.getById(organizationId, charge.sessionId);
  if (sessao) {
    if (sessao.status !== 'completed') {
      throw new ApplicationError(
        'INVALID_FISCAL_STATE',
        'A NFS-e só pode ser emitida para um atendimento concluído.',
        422
      );
    }
    const inicioAtendimento = sessao.actualStart ?? sessao.scheduledStart;
    const comp = competenciaNfseDoAtendimento(inicioAtendimento);
    const hoje = competenciaNfseDoAtendimento(new Date().toISOString());
    return { competencia: comp > hoje ? hoje : comp, inicioAtendimento };
  }

  const agendamentoDireto = await store.appointments.getById(organizationId, charge.sessionId);
  const agendamentosDoPaciente = agendamentoDireto
    ? []
    : await store.appointments.list({
        organizationId,
        patientId: charge.patientId,
        professionalId: charge.professionalId,
        statuses: ['completed'],
      });
  const agendamento = agendamentoDireto
    ?? agendamentosDoPaciente.find((item) => item.clinicalSessionId === charge.sessionId);

  if (!agendamento) {
    throw new ApplicationError(
      'FISCAL_SESSION_REQUIRED',
      'A cobrança não está vinculada a um atendimento. Vincule-a à sessão realizada antes de emitir a NFS-e.',
      422
    );
  }
  if (agendamento.status !== 'completed') {
    throw new ApplicationError(
      'INVALID_FISCAL_STATE',
      'A NFS-e só pode ser emitida para um atendimento concluído.',
      422
    );
  }
  const inicioAtendimento = agendamento.startsAt;
  const competenciaCalculada = competenciaNfseDoAtendimento(inicioAtendimento);
  const hoje = competenciaNfseDoAtendimento(new Date().toISOString());
  return {
    competencia: competenciaCalculada > hoje ? hoje : competenciaCalculada,
    inicioAtendimento,
  };
}

/**
 * Monta a conferência antes de uma emissão fiscal real.
 *
 * Ainda não envia nada à SEFIN: enquanto certificado e credenciais não forem
 * configurados, devolver a prévia é o único comportamento seguro. Assim a tela
 * pode validar o cadastro sem criar uma NFS-e fictícia nem permitir duplicidade.
 */
export async function getNfsePreview(
  context: RequestContext,
  chargeId: string
): Promise<PreviaNfse> {
  exigirAdminFiscal(context);
  const store = getApplicationStore();
  const { organizationId } = context.actor;
  const ledger = await store.financial.getLedger({ organizationId, chargeIds: [chargeId] });
  const charge = ledger.charges.find((item) => item.id === chargeId);
  if (!charge) throw new ApplicationError('NOT_FOUND', 'Cobrança não encontrada.', 404);

  const valorRecebido = ledger.payments
    .filter((payment) => payment.chargeId === chargeId && payment.status === 'confirmed')
    .reduce((total, payment) => total + payment.amountCents, 0);
  const valorEstornado = ledger.refunds
    .filter((refund) => ledger.payments.some((payment) => payment.id === refund.paymentId && payment.chargeId === chargeId))
    .reduce((total, refund) => total + refund.amountCents, 0);
  const baseFiscal = avaliarBaseFiscalAtendimento({
    valorBrutoCents: charge.amountCents,
    valorPagoConfirmadoCents: valorRecebido,
    valorEstornadoCents: valorEstornado,
    statusCobranca: charge.status,
  });
  if (!baseFiscal.apta) {
    if (baseFiscal.motivo === 'estorno_exige_revisao') {
      throw new ApplicationError(
        'FISCAL_REFUND_REVIEW_REQUIRED',
        'Esta cobrança possui estorno. Defina com a contabilidade se a nota deve ser cancelada ou substituída antes de prosseguir.',
        422
      );
    }
    throw new ApplicationError(
      'INVALID_FISCAL_STATE',
      baseFiscal.motivo === 'sem_pagamento_confirmado'
        ? 'A NFS-e só pode ser preparada para um pagamento confirmado.'
        : 'A NFS-e só pode ser preparada para uma cobrança integralmente quitada.',
      422
    );
  }

  // O botão da tabela já não oferece emissão individual do que a empresa pagou,
  // mas a regra não pode viver só lá: quem chega por uma aba antiga ou direto
  // pela rota emitiria uma nota contra o paciente por uma sessão que ele não
  // pagou — e a receita apareceria duas vezes, já que a fatura PJ tem a sua.
  const convenio = (await metadadosConvenios(organizationId, [chargeId])).get(chargeId);
  if (quitadaPelaEmpresa({
    custeadoPelaEmpresa: convenio?.custeado,
    faturaConvenioId: convenio?.faturaId,
    paymentMethod: charge.paymentMethod,
  })) {
    throw new ApplicationError(
      'INVALID_FISCAL_STATE',
      'Esta sessão foi quitada pela empresa. A NFS-e sai na fatura PJ do convênio, não por sessão.',
      422
    );
  }

  const fatoFiscal = await competenciaFiscalDaCobranca(organizationId, charge);

  const paciente = await store.identities.getPatient(organizationId, charge.patientId);
  const lead = await leadFiscalDoPaciente(organizationId, charge.patientId);

  // O CPF pode estar em dois lugares, e os dois valem: a triagem, para quem
  // chegou pela vitrine, e o cadastro, para quem a recepção lançou direto.
  // Olhar só a triagem transformava metade dos pacientes em nota impossível.
  const ficha = registrationSource(store.identities);
  const contatos = contactSource(store.identities);
  const registro = ficha ? await ficha.getPatientRegistration(organizationId, charge.patientId) : null;
  const cadastro = !registro && contatos ? (await contatos.listPatientContacts(organizationId))[charge.patientId] : undefined;
  // O cadastro vem primeiro: é ele que a recepção corrige, e a triagem guarda o
  // que foi digitado na chegada. Mesma ordem de `CPF_CADASTRO_SQL` no link de agenda.
  const cpf = registro?.cpf?.replace(/\D/g, '') || cadastro?.documento?.replace(/\D/g, '') || lead?.cpf?.replace(/\D/g, '') || undefined;
  const email = normalizarEmailPaciente(registro?.email) ?? normalizarEmailPaciente(cadastro?.email) ?? normalizarEmailPaciente(lead?.email);

  // Com responsável financeiro, a nota sai em nome dele (6.03 e 6.04): nome e
  // CPF dele, nunca o nome do paciente com o CPF de outra pessoa.
  const responsavel = lead?.responsavelFinanceiro;
  const tomadorCpf = responsavel ? responsavel.cpf : cpf;
  const tomadorEmail = responsavel ? normalizarEmailPaciente(responsavel.email) ?? email : email;

  const camposPendentes: string[] = [];
  if (!tomadorCpf) camposPendentes.push('CPF do tomador');
  if (!tomadorEmail) camposPendentes.push(responsavel ? 'e-mail válido do responsável financeiro' : 'e-mail válido do paciente');

  // O certificado responde se a emissão é possível hoje. Antes isto era um
  // `false` fixo; agora vencer o certificado, ou trocá-lo por um de outro
  // CNPJ, desabilita o botão de emitir por si só.
  const certificado = statusCertificadoNfse();

  return {
    chargeId,
    paciente: {
      ref: charge.patientId,
      nome: responsavel?.nome ?? paciente?.displayName ?? lead?.nomePaciente ?? charge.patientId,
      cpf: tomadorCpf,
      email: tomadorEmail,
    },
    competencia: fatoFiscal.competencia,
    descricaoServico: descricaoFiscalDaSessao(fatoFiscal.inicioAtendimento),
    // A nota documenta o serviço prestado. Taxa do gateway, split 70/30 e
    // data/valor do repasse não reduzem o valor fiscal do atendimento.
    valorCents: baseFiscal.valorCents,
    servico: CONFIGURACAO_FISCAL_VIVER_MAIS,
    camposPendentes,
    integracaoConfigurada: certificado.apto,
    ambiente: ambienteNfse(),
    certificado,
  };
}

const rotuloStatus: Record<ChargeStatus, string> = {
  draft: 'Rascunho',
  paid: 'Pago',
  pending: 'Pendente',
  partially_paid: 'Parcial',
  overdue: 'Vencido',
  refunded: 'Estornado',
  cancelled: 'Cancelado',
};

function escaparCsv(valor: string | number): string {
  const texto = String(valor);
  return /[";\r\n]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto;
}

function linha(valores: readonly (string | number)[]): string {
  return valores.map(escaparCsv).join(';');
}

function reais(centavos: number): string {
  return (centavos / 100).toFixed(2).replace('.', ',');
}

function dataBr(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(iso));
}

/**
 * CSV com `;` e vírgula decimal porque quem abre é o Excel em português, que
 * com `,` como separador de campo joga a planilha inteira numa coluna só. O
 * BOM na frente é o que faz o acento aparecer.
 */
export async function exportClinicFinanceCsv(
  context: RequestContext,
  filter: FinancialFilter = {}
): Promise<string> {
  const panorama = await getClinicFinanceOverview(context, filter);
  const { resumo } = panorama;

  return [
    '﻿FINANCEIRO DA CLÍNICA — VIVER MAIS PSICOLOGIA',
    linha(['Métrica', 'Valor']),
    linha(['Atendimentos no período', resumo.atendimentos]),
    linha(['Atendimentos liquidados', resumo.liquidados]),
    linha(['Cobranças vencidas', resumo.vencidos]),
    linha(['Faturado', reais(resumo.faturadoCents)]),
    linha(['Recebido', reais(resumo.recebidoCents)]),
    linha(['Crédito dos psicólogos (70%)', reais(resumo.creditoPsicologosCents)]),
    linha(['Receita da clínica (30%)', reais(resumo.receitaClinicaCents)]),
    linha(['Taxas de pagamento (absorvidas pela clínica)', reais(resumo.taxasPagamentoCents)]),
    linha(['Receita líquida da clínica', reais(resumo.receitaClinicaLiquidaCents)]),
    linha(['Provisionado de convênios', reais(resumo.provisionadoConvenioCents)]),
    linha(['Em aberto', reais(resumo.emAbertoCents)]),
    linha(['Vencido', reais(resumo.vencidoCents)]),
    linha(['Inadimplência', `${(resumo.inadimplencia * 100).toFixed(2).replace('.', ',')}%`]),
    '',
    'ATENDIMENTOS NO PERÍODO',
    linha([
      'Cobrança',
      'Sessão',
      'Paciente',
      'Convênio',
      'Psicólogo',
      'Vencimento',
      'Status',
      'Forma de pagamento',
      'Valor líquido',
      'Recebido',
      'Em aberto',
      'Crédito psicólogo (70%)',
      'Receita clínica (30%)',
    ]),
    ...panorama.atendimentos.map((item) =>
      linha([
        item.chargeId,
        item.sessionId,
        item.pacienteNome,
        item.convenioNome ?? '',
        item.psicologoNome,
        dataBr(item.vencimentoEm),
        rotuloStatus[item.status],
        item.formaPagamento ? rotuloFormaPagamento(item.formaPagamento) : '',
        reais(item.valorLiquidoCents),
        reais(item.recebidoCents),
        reais(item.emAbertoCents),
        reais(item.creditoPsicologoCents),
        reais(item.receitaClinicaCents),
      ])
    ),
    '',
    'CONSOLIDADO POR PSICÓLOGO',
    linha([
      'Psicólogo',
      'Atendimentos',
      'Faturado',
      'Recebido',
      'Em aberto',
      'Crédito psicólogo (70%)',
      'Receita clínica (30%)',
    ]),
    ...panorama.porPsicologo.map((item) =>
      linha([
        item.psicologoNome,
        item.atendimentos,
        reais(item.faturadoCents),
        reais(item.recebidoCents),
        reais(item.emAbertoCents),
        reais(item.creditoPsicologoCents),
        reais(item.receitaClinicaCents),
      ])
    ),
  ].join('\r\n');
}
