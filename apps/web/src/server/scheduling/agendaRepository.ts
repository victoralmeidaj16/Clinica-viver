import { readPatientAccessibility, type PatientAccessibility } from '@/lib/patientAccessibility';
import { savePatientAccessibility } from '@/server/persistence/mysql/patientAccessibility';
import 'server-only';
import { prazoSolicitadoSql } from '@/server/payments/sessionChargeDueQueue';
import { reservarCotaContratual, fixarCotaAntesDeCancelar, travarPacienteParaReserva } from '@/server/persistence/mysql/politicaReserva';
import { consumirPacote } from '@/server/scheduling/pacoteAgendamento';
import { concluirReagendamento } from './agendaReagendamentoEffects';

import { appointmentFundingQuotaAvailable, assertRescheduledFundingQuota } from '@/server/persistence/mysql/appointmentFundingQuota';
import { resetAppointmentChargeDue } from '@/server/payments/sessionChargeDue';
import { expireUnstartedChargeCheckouts, hasReservedChargePayment } from '@/server/payments/chargeCheckoutGuard';

import { CPF_CADASTRO_SQL } from '@/server/persistence/mysql/patientCpfSql';
import { responsavelFinanceiroDisponivel } from '@/server/persistence/mysql/responsavelFinanceiroSql';
import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { getMysqlPool, isMysqlConfigured } from '@/server/oci/runtime';
import { fromSqlTimestamp, instanteSql, instituicaoId, rowId } from '@/server/persistence/mysql/mappers';
import { custeioDoAgendamentoSql } from '@/server/persistence/mysql/custeioSql';
import { patientSessionPricingFromRow, resolvePatientSessionAmountCents } from '@/server/persistence/mysql/patientSessionPricing';
import { precosConfigurados } from '@/server/application/precosAtendimento';
import {
  disponibilidadePadraoDoCadastro,
  FUSO_CLINICA,
  gerarSlots,
  isValidAppointmentDuration,
  type IntervaloOcupado,
  type JanelaDisponibilidade,
  type Slot,
} from '@thats-life/core';
import { podeConfirmarRealizacao } from '@/lib/appointmentWorkflow';
import { CLINICAL_SERVICES } from '@/lib/manualAppointment';
import { duracaoCompativelComPublico, publicoColetivo, publicoDaSessao } from '@/lib/publicoDuracaoSessao';
import { normalizarPublicoAlvo } from '@thats-life/core/src/viverMaisAudience';
import { profissionalAtendePublico, publicoDoVinculo } from './publicoDoVinculo';
import { registrarCobrancaContratual } from '@/server/payments/companySessionCharge';
import { diferencasDoAgendamento, type MudancaAgendamento } from '@/lib/alteracoesAgendamento';
import { registrarAlteracaoAgendamento, tabelaDeAlteracoesAusente } from '@/server/persistence/mysql/agendamentoAlteracoesRepository';
import type { AutorDaSessao } from '@/server/application/autorGestao';
import { reconciliarCreditoEmpresarial } from './creditoCorrecaoAdministrativa';
import type { RescheduleRequestSummary } from './rescheduleRequestRepository';

/**
 * Agenda: janelas recorrentes, bloqueios e marcação pública.
 *
 * Segue o desenho do link de pagamento — SQL direto, sem passar pelo agregado
 * de `@thats-life/core`. O agregado exige ator de equipe autorizado e chave de
 * idempotência por comando, e quem marca aqui é o paciente pelo link, que não
 * tem sessão nem papel. O que não abre mão é da unicidade de horário, e essa
 * mora no índice `clinica_agendamentos_slot_uq`, não nesta camada.
 */

export interface AgendaProfile {
  token: string;
  organizationId: string;
  professionalId: string;
  professionalName: string;
  /** Serviços homologados para o profissional; vazio mantém compatibilidade legada. */
  servicosHabilitados: readonly string[];
}

export interface PacienteIdentificado {
  acessibilidade?: PatientAccessibility | null;
  patientRef: string;
  patientRowId: string;
  nome: string;
  organizationId: string;
  professionalId: string;
  professionalRowId: string;
  professionalName: string;
  sessionAmountCents: number;
  serviceKey?: string;
  publico?: string;
  triageMode?: string;
}

export interface BloqueioAgenda {
  id: string;
  inicio: string;
  fim: string;
  motivo?: string;
  /** `dia` é férias/folga e tira do rodízio; `horario` é um buraco na agenda. */
  tipo: 'dia' | 'horario';
}

export interface AgendamentoResumo {
  pacienteRef?: string;
  agendamentoRef?: string;
  id: string;
  versao?: number;
  pacienteNome: string;
  inicio: string;
  fim: string;
  modalidade: 'presencial' | 'online' | 'telefone';
  serviceKey?: string;
  status: string;
  origem: string;
  criadoEm: string;
  realizadoEm?: string;
  linkPagamento: string;
  pagamentoStatus?: string;
  formaPagamento?: string;
  vencimentoCobrancaEm?: string;
  prazoSolicitado?: string;
  custeadoPelaEmpresa: boolean;
  convenioNome?: string;
  podeConfirmarRealizacao: boolean;
  solicitacaoReagendamento?: RescheduleRequestSummary;
}

interface ProfileRow extends RowDataPacket {
  token_link_agenda: string;
  organizacao_ref: string;
  organizacao_id: string;
  profissional_ref: string;
  profissional_id: string;
  nome: string;
  servicos_habilitados: string | null;
}

const PROFILE_SELECT = `
  SELECT p.token_link_agenda, o.ref_core AS organizacao_ref, o.id AS organizacao_id,
         p.ref_core AS profissional_ref, p.id AS profissional_id, p.nome,
         COALESCE(
           (SELECT cp.servicos_habilitados
              FROM clinica_cadastros_psicologos cp
             WHERE cp.profissional_ref = p.ref_core
             ORDER BY cp.atualizado_em DESC
             LIMIT 1),
           (SELECT GROUP_CONCAT(e.especialidade ORDER BY e.especialidade SEPARATOR ',')
              FROM clinica_profissionais_especialidades e
             WHERE e.profissional_id = p.id)
         ) AS servicos_habilitados
    FROM clinica_profissionais p
    JOIN clinica_organizacoes o ON o.id = p.organizacao_id
   WHERE p.instituicao_id = ? AND p.ativo = 1`;

function perfil(row: ProfileRow): AgendaProfile {
  let servicosHabilitados: string[] = [];
  if (row.servicos_habilitados) {
    try {
      const parsed = JSON.parse(row.servicos_habilitados);
      servicosHabilitados = Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      servicosHabilitados = row.servicos_habilitados.split(',').map((item) => item.trim()).filter(Boolean);
    }
  }
  return {
    token: row.token_link_agenda,
    organizationId: row.organizacao_ref,
    professionalId: row.profissional_ref,
    professionalName: row.nome,
    servicosHabilitados,
  };
}

export async function getPublicAgendaProfile(token: string): Promise<AgendaProfile | null> {
  const [rows] = await getMysqlPool().query<ProfileRow[]>(
    `${PROFILE_SELECT} AND p.token_link_agenda = ? LIMIT 1`,
    [instituicaoId(), token]
  );
  return rows[0] ? perfil(rows[0]) : null;
}

/**
 * Token do profissional logado, criado na primeira leitura.
 *
 * A migração preenche os cadastros existentes; este caminho cobre o
 * profissional credenciado depois dela, que abriria a aba Agenda sem link.
 */
export async function getProfessionalAgendaProfile(
  organizationId: string,
  professionalId: string
): Promise<AgendaProfile | null> {
  const pool = getMysqlPool();
  const consulta = () =>
    pool.query<ProfileRow[]>(`${PROFILE_SELECT} AND o.ref_core = ? AND p.ref_core = ? LIMIT 1`, [
      instituicaoId(),
      organizationId,
      professionalId,
    ]);

  let [rows] = await consulta();
  if (!rows[0]) return null;
  if (!rows[0].token_link_agenda) {
    await pool.execute(
      `UPDATE clinica_profissionais SET token_link_agenda = ?
        WHERE instituicao_id = ? AND ref_core = ? AND token_link_agenda IS NULL`,
      [randomUUID().replaceAll('-', ''), instituicaoId(), professionalId]
    );
    [rows] = await consulta();
  }
  return rows[0] ? perfil(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Janelas de disponibilidade
// ---------------------------------------------------------------------------

export interface JanelaEditavel {
  diaSemana: number;
  horaInicio: string;
  horaFim: string;
  duracaoMin: number;
  intervaloMin: number;
  modalidade: 'presencial' | 'online';
}

interface PreferenciasAgendaRow extends RowDataPacket {
  turnos_disponiveis: unknown;
  modalidade_atendimento: string | null;
}

function listaJson(valor: unknown): string[] {
  let dados = valor;
  if (typeof valor === 'string') {
    try {
      dados = JSON.parse(valor) as unknown;
    } catch {
      dados = [];
    }
  }
  return Array.isArray(dados)
    ? dados.filter((item): item is string => typeof item === 'string')
    : [];
}

async function disponibilidadePadrao(professionalId: string, connection: Pool | PoolConnection = getMysqlPool()): Promise<JanelaEditavel[]> {
  const [rows] = await connection.query<PreferenciasAgendaRow[]>(
    `SELECT turnos_disponiveis, modalidade_atendimento
       FROM clinica_cadastros_psicologos
      WHERE instituicao_id = ? AND profissional_ref = ?
      ORDER BY atualizado_em DESC
      LIMIT 1`,
    [instituicaoId(), professionalId]
  );
  return disponibilidadePadraoDoCadastro({
    turnos: listaJson(rows[0]?.turnos_disponiveis),
    modalidadeAtendimento: rows[0]?.modalidade_atendimento ?? undefined,
  }).map((janela) => ({ ...janela, intervaloMin: janela.intervaloMin ?? 0 }));
}

export async function listAvailability(
  organizationId: string,
  professionalId: string
): Promise<JanelaEditavel[]> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT d.dia_semana, d.hora_inicio, d.hora_fim, d.duracao_min, d.intervalo_min, d.modalidade
       FROM clinica_disponibilidades d
       JOIN clinica_profissionais p ON p.id = d.profissional_id
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
      WHERE d.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
      ORDER BY d.dia_semana, d.hora_inicio`,
    [instituicaoId(), organizationId, professionalId]
  );
  if (rows.length === 0) {
    const [profiles] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT p.disponibilidade_configurada FROM clinica_profissionais p
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
       WHERE p.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ? LIMIT 1`,
      [instituicaoId(), organizationId, professionalId]
    );
    if (Number(profiles[0]?.disponibilidade_configurada) === 1) return [];
    return disponibilidadePadrao(professionalId);
  }
  return rows.map((row) => ({
    diaSemana: Number(row.dia_semana),
    horaInicio: String(row.hora_inicio).slice(0, 5),
    horaFim: String(row.hora_fim).slice(0, 5),
    duracaoMin: Number(row.duracao_min),
    intervaloMin: Number(row.intervalo_min ?? 0),
    modalidade: row.modalidade === 'online' ? 'online' : 'presencial',
  }));
}

/**
 * Substitui o quadro semanal inteiro.
 *
 * Enviar a grade completa em vez de um diff é o que faz a tela e o banco não
 * divergirem: o profissional arrasta linhas para dentro e para fora do quadro,
 * e reconstruir a diferença no cliente daria a ele a chance de errar.
 * Agendamentos já marcados não são tocados — o horário combinado com um
 * paciente não desaparece porque a janela recorrente mudou.
 */
export async function replaceAvailability(
  organizationId: string,
  professionalId: string,
  janelas: readonly JanelaEditavel[]
): Promise<void> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [profRows] = await connection.query<RowDataPacket[]>(
      `SELECT p.id FROM clinica_profissionais p
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
        WHERE p.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ? LIMIT 1 FOR UPDATE`,
      [instituicaoId(), organizationId, professionalId]
    );
    const profissionalRowId = profRows[0]?.id as string | undefined;
    if (!profissionalRowId) throw new Error('Perfil profissional não encontrado.');

    await connection.execute(
      'DELETE FROM clinica_disponibilidades WHERE instituicao_id = ? AND profissional_id = ?',
      [instituicaoId(), profissionalRowId]
    );
    await connection.execute(
      'UPDATE clinica_profissionais SET disponibilidade_configurada = 1 WHERE instituicao_id = ? AND id = ?',
      [instituicaoId(), profissionalRowId]
    );
    for (const janela of janelas) {
      await connection.execute(
        `INSERT INTO clinica_disponibilidades
           (id, instituicao_id, profissional_id, dia_semana, hora_inicio, hora_fim,
            duracao_min, intervalo_min, modalidade)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          instituicaoId(),
          profissionalRowId,
          janela.diaSemana,
          `${janela.horaInicio}:00`,
          `${janela.horaFim}:00`,
          janela.duracaoMin,
          janela.intervaloMin,
          janela.modalidade,
        ]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

// ---------------------------------------------------------------------------
// Bloqueios
// ---------------------------------------------------------------------------

export async function listBlocks(
  organizationId: string,
  professionalId: string
): Promise<BloqueioAgenda[]> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT b.id, b.inicio, b.fim, b.motivo, b.tipo
       FROM clinica_agenda_bloqueios b
       JOIN clinica_profissionais p ON p.id = b.profissional_id
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
      WHERE b.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
        AND b.fim >= UTC_TIMESTAMP(3)
      ORDER BY b.inicio`,
    [instituicaoId(), organizationId, professionalId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    inicio: instanteSql(row.inicio).toISOString(),
    fim: instanteSql(row.fim).toISOString(),
    motivo: row.motivo ? String(row.motivo) : undefined,
    tipo: row.tipo === 'dia' ? 'dia' : 'horario',
  }));
}

export async function createBlock(
  organizationId: string,
  professionalId: string,
  input: { inicio: string; fim: string; motivo?: string; tipo?: 'dia' | 'horario' }
): Promise<'created' | 'appointment_conflict' | 'block_conflict'> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [profRows] = await connection.query<RowDataPacket[]>(
      `SELECT p.id FROM clinica_profissionais p
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
        WHERE p.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
        LIMIT 1 FOR UPDATE`,
      [instituicaoId(), organizationId, professionalId]
    );
    const profissionalRowId = profRows[0]?.id as string | undefined;
    if (!profissionalRowId) throw new Error('Perfil profissional não encontrado.');

    const parametros = [
      instituicaoId(), profissionalRowId, new Date(input.fim), new Date(input.inicio),
    ];
    const [agendamentos] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM clinica_agendamentos
        WHERE instituicao_id = ? AND profissional_id = ? AND status <> 'cancelado'
          AND inicio < ? AND COALESCE(fim, DATE_ADD(inicio, INTERVAL duracao_min MINUTE)) > ?
        LIMIT 1 FOR UPDATE`,
      parametros
    );
    if (agendamentos.length > 0) {
      await connection.rollback();
      return 'appointment_conflict';
    }

    const [bloqueios] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM clinica_agenda_bloqueios
        WHERE instituicao_id = ? AND profissional_id = ? AND inicio < ? AND fim > ?
        LIMIT 1 FOR UPDATE`,
      parametros
    );
    if (bloqueios.length > 0) {
      await connection.rollback();
      return 'block_conflict';
    }

    await connection.execute(
      `INSERT INTO clinica_agenda_bloqueios
         (id, instituicao_id, profissional_id, inicio, fim, motivo, tipo)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), instituicaoId(), profissionalRowId, new Date(input.inicio),
        new Date(input.fim), input.motivo?.trim() || null, input.tipo ?? 'horario']
    );
    await connection.commit();
    return 'created';
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function deleteBlock(
  organizationId: string,
  professionalId: string,
  blockId: string
): Promise<void> {
  // O `JOIN` na cláusula é o que impede um psicólogo de apagar o bloqueio de
  // outro passando um id que não é dele.
  await getMysqlPool().execute(
    `DELETE b FROM clinica_agenda_bloqueios b
       JOIN clinica_profissionais p ON p.id = b.profissional_id
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
      WHERE b.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ? AND b.id = ?`,
    [instituicaoId(), organizationId, professionalId, blockId]
  );
}

// ---------------------------------------------------------------------------
// Agendamentos
// ---------------------------------------------------------------------------

export async function listAppointments(
  organizationId: string,
  professionalId: string,
  desde: Date,
  agora: Date = new Date()
): Promise<AgendamentoResumo[]> {
  // Listar não conclui atendimento. A transição para `realizado` pertence a
  // `completeAppointment`, que cria a sessão clínica dos indicadores e provisiona
  // a cobrança empresarial; um UPDATE aqui trocava só o status e deixava o
  // atendimento parecendo concluído sem nada disso ter acontecido.
  const connection = await getMysqlPool().getConnection();
  try {
    const rows: RowDataPacket[] = [];
    const tamanhoPagina = 200;
    let pagina: RowDataPacket[];
    do {
    [pagina] = await connection.query<RowDataPacket[]>(
      `SELECT a.id, a.versao, a.ref_core AS agendamento_ref, pa.ref_core AS paciente_ref, a.inicio, a.fim, a.duracao_min, a.modalidade, a.servico_key, a.status,
              a.sessao_clinica_ref,
              a.origem_criacao, a.criado_em, a.realizado_em, a.token_pagamento_sessao,
              COALESCE(pa.nome_social, pa.nome) AS paciente_nome,
              conv.nome AS convenio_nome,
              ${custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' })}
                AS custeado_pela_empresa,
              (SELECT c.status FROM financeiro_cobrancas c
                WHERE c.instituicao_id = a.instituicao_id
                  AND c.organizacao_ref = o.ref_core
                  AND c.sessao_ref IN (a.ref_core, a.sessao_clinica_ref)
                ORDER BY c.criado_em DESC LIMIT 1) AS pagamento_status
              ,(SELECT c.forma_pagamento FROM financeiro_cobrancas c
                WHERE c.instituicao_id = a.instituicao_id
                  AND c.organizacao_ref = o.ref_core
                  AND c.sessao_ref IN (a.ref_core, a.sessao_clinica_ref)
                ORDER BY c.criado_em DESC LIMIT 1) AS forma_pagamento
              ,COALESCE((SELECT c.vence_em FROM financeiro_cobrancas c
                WHERE c.instituicao_id = a.instituicao_id
                  AND c.organizacao_ref = o.ref_core
                  AND c.sessao_ref IN (a.ref_core, a.sessao_clinica_ref)
                ORDER BY c.criado_em DESC LIMIT 1), a.cobranca_vence_em) AS vencimento_cobranca_em,
      ${prazoSolicitadoSql('a.instituicao_id','a.id')} AS prazo_solicitado,
              sr.id AS solicitacao_id, sr.numero AS solicitacao_numero,
              sr.inicio_atual AS solicitacao_inicio_atual, sr.fim_atual AS solicitacao_fim_atual,
              sr.inicio_solicitado, sr.fim_solicitado, sr.modalidade_solicitada, sr.solicitado_em
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
         JOIN clinica_pacientes pa ON pa.id = a.paciente_id
         LEFT JOIN clinica_convenios conv
           ON conv.instituicao_id = pa.instituicao_id AND conv.organizacao_ref = o.ref_core
          AND conv.ref_core = pa.convenio_ref
         LEFT JOIN clinica_solicitacoes_reagendamento sr
           ON sr.instituicao_id = a.instituicao_id AND sr.agendamento_id = a.id AND sr.status = 'pendente'
        WHERE a.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
          AND (a.inicio >= ? OR a.status IN ('agendado', 'confirmado'))
        ORDER BY a.inicio, a.id
        LIMIT ? OFFSET ?`,
      [instituicaoId(), organizationId, professionalId, desde, tamanhoPagina, rows.length]
    );
    rows.push(...pagina);
    } while (pagina.length === tamanhoPagina);

    return rows.map((row) => {
      const fim = row.fim
        ? instanteSql(row.fim)
        : new Date(instanteSql(row.inicio).getTime() + Number(row.duracao_min) * 60_000);
      // O status devolvido é o que está gravado. Colapsar "já passou" em
      // "realizado" aqui escondia da interface justamente os atendimentos que
      // ainda esperam a confirmação do psicólogo.
      const status = String(row.status);

      return {
        id: String(row.id),
        versao: Number(row.versao),
        pacienteNome: String(row.paciente_nome ?? 'Paciente'),
        pacienteRef: row.paciente_ref ? String(row.paciente_ref) : undefined,
        agendamentoRef: row.agendamento_ref ? String(row.agendamento_ref) : undefined,
        inicio: instanteSql(row.inicio).toISOString(),
        fim: fim.toISOString(),
        modalidade: row.modalidade,
        serviceKey: row.servico_key ? String(row.servico_key) : undefined,
        status,
        origem: String(row.origem_criacao),
        criadoEm: instanteSql(row.criado_em).toISOString(),
        realizadoEm: row.realizado_em ? instanteSql(row.realizado_em).toISOString() : undefined,
        linkPagamento: `/pagar/sessao/${String(row.token_pagamento_sessao)}`,
        pagamentoStatus: row.pagamento_status ? String(row.pagamento_status) : undefined,
        formaPagamento: row.forma_pagamento ? String(row.forma_pagamento) : undefined,
        vencimentoCobrancaEm: fromSqlTimestamp(row.vencimento_cobranca_em),
        prazoSolicitado: fromSqlTimestamp(row.prazo_solicitado),
        custeadoPelaEmpresa: Boolean(row.custeado_pela_empresa),
        convenioNome: row.convenio_nome ? String(row.convenio_nome) : undefined,
        podeConfirmarRealizacao: podeConfirmarRealizacao(status, fim, agora, !row.sessao_clinica_ref),
        solicitacaoReagendamento: row.solicitacao_id ? {
          id: String(row.solicitacao_id),
          sequence: Number(row.solicitacao_numero),
          appointmentId: String(row.id),
          currentStartsAt: instanteSql(row.solicitacao_inicio_atual).toISOString(),
          currentEndsAt: instanteSql(row.solicitacao_fim_atual).toISOString(),
          requestedStartsAt: instanteSql(row.inicio_solicitado).toISOString(),
          requestedEndsAt: instanteSql(row.fim_solicitado).toISOString(),
          requestedModality: row.modalidade_solicitada,
          requestedAt: instanteSql(row.solicitado_em).toISOString(),
        } : undefined,
      };
    });
  } finally {
    connection.release();
  }
}

export type ResultadoConfirmacaoRealizacao =
  | 'completed'
  | 'already_completed'
  | 'too_early'
  | 'not_found'
  | 'invalid_status';

/** Confirma o atendimento somente depois do fim previsto e dentro do perfil dono da agenda. */
export async function completeAppointment(
  organizationId: string,
  professionalId: string,
  appointmentId: string,
  agora: Date = new Date(),
  autorGestao?: AutorDaSessao
): Promise<ResultadoConfirmacaoRealizacao> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const resultado = await concluirNaTransacao(connection, organizationId, professionalId, appointmentId, agora, autorGestao);
    if (resultado === 'completed') await connection.commit();
    else await connection.rollback();
    return resultado;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function concluirNaTransacao(
  connection: PoolConnection, organizationId: string, professionalId: string, appointmentId: string,
  agora: Date, autorGestao?: AutorDaSessao
): Promise<ResultadoConfirmacaoRealizacao> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT a.id, a.ref_core, a.sessao_clinica_ref, a.status, a.inicio, a.modalidade,
              a.custeio_aguarda_autorizacao, conv.valor_sessao_contrato_centavos,
              o.ref_core AS organizacao_ref, pa.ref_core AS paciente_ref, conv.ref_core AS convenio_ref,
              p.ref_core AS profissional_ref,
              conv.nome AS convenio_nome,
              ${custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' })}
                AS custeado_pela_empresa,
              COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) AS fim,
              (SELECT c.ref_core FROM financeiro_cobrancas c
                WHERE c.instituicao_id = a.instituicao_id
                  AND c.organizacao_ref = o.ref_core AND c.sessao_ref = a.ref_core
                  AND c.status <> 'cancelled'
                ORDER BY c.criado_em DESC LIMIT 1) AS cobranca_ref
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
         JOIN clinica_pacientes pa ON pa.id = a.paciente_id
         LEFT JOIN clinica_convenios conv
           ON conv.instituicao_id = pa.instituicao_id AND conv.organizacao_ref = o.ref_core
          AND conv.ref_core = COALESCE(a.custeio_convenio_ref, pa.convenio_ref)
        WHERE a.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ? AND (a.id = ? OR a.ref_core = ?)
        LIMIT 1 FOR UPDATE`,
    [instituicaoId(), organizationId, professionalId, appointmentId, appointmentId]
  );
  const appointment = rows[0];
  if (!appointment) {
    return 'not_found';
  }
  if (appointment.custeio_aguarda_autorizacao) throw new Error('A Gestão precisa autorizar o custeio antes da conclusão.');
  const statusAtual = String(appointment.status);
  // Um atendimento gravado como realizado mas sem sessão clínica é resquício
  // da sincronização automática que trocava o status na listagem. Ele ainda
  // precisa da materialização, então segue pelo fluxo em vez de sair aqui.
  if (statusAtual === 'realizado' && appointment.sessao_clinica_ref) {
    return 'already_completed';
  }
  if (!['agendado', 'confirmado', 'realizado'].includes(statusAtual)) {
    return 'invalid_status';
  }
  if (Date.parse(fromSqlTimestamp(appointment.fim)!) > agora.getTime()) {
    return 'too_early';
  }

  // A confirmação operacional também materializa a sessão clínica usada
  // pelos indicadores e pela competência fiscal. Não há conteúdo clínico:
  // é apenas o fato de atendimento, sua janela e seus vínculos.
  const sessionRef = String(
    appointment.sessao_clinica_ref || `session-${String(appointment.ref_core)}`
  );
  const step = { status: 'skipped', attemptCount: 0, updatedAt: agora.toISOString() };
  const automation = {
    transcription: step,
    clinicalDraft: step,
    patientHandoff: step,
    billing: step,
    receipt: step,
    notification: step,
  };
  const mode = appointment.modalidade === 'online'
    ? 'video'
    : appointment.modalidade === 'telefone' ? 'phone' : 'in_person';
  await connection.execute(
    `INSERT IGNORE INTO clinica_sessoes
         (id, instituicao_id, organizacao_ref, ref_core, paciente_ref,
          profissional_principal_ref, profissionais_atribuidos, status, modalidade,
          inicio_previsto, fim_previsto, inicio_real, fim_real, consentimentos,
          automacao_plano, automacao_estado, cobranca_ref, versao, criado_em, atualizado_em)
       VALUES (?, ?, ?, ?, ?, ?, CAST(? AS JSON), 'completed', ?, ?, ?, ?, ?,
               CAST('[]' AS JSON), CAST(? AS JSON), CAST(? AS JSON), ?, 1, ?, ?)`,
    [
      rowId('sessao_clinica', sessionRef), instituicaoId(), appointment.organizacao_ref,
      sessionRef, appointment.paciente_ref, appointment.profissional_ref,
      JSON.stringify([appointment.profissional_ref]), mode, appointment.inicio,
      appointment.fim, appointment.inicio, appointment.fim,
      JSON.stringify({ transcription: false, patientHandoff: false, billing: false,
        receipt: false, notification: false }),
      JSON.stringify(automation), appointment.cobranca_ref ?? null, agora, agora,
    ]
  );
  // É aqui que o custeio da sessão deixa de ser uma conta e vira um fato.
  // Enquanto era recalculado a cada consulta, editar a cota do paciente
  // reescrevia o passado: subir de quatro para seis mandava para a empresa
  // sessões que o paciente já tinha pago, e descer cobrava de novo quem já
  // quitou. Gravado no agendamento, o que foi decidido fica decidido.
  //
  // Uma cobrança individual já emitida decide sozinha: ela nasceu no
  // agendamento, quando a cota ainda comportava outra sessão, e mandar a
  // mesma sessão para o boleto da empresa cobraria o atendimento duas vezes.
  const custeadoPelaEmpresa = Boolean(appointment.convenio_ref && appointment.custeado_pela_empresa)
    && !appointment.cobranca_ref;
  await connection.execute(
    `UPDATE clinica_agendamentos
          SET status = 'realizado', realizado_em = ?, sessao_clinica_ref = ?,
              custeado_pela_empresa = ?, custeio_convenio_ref = ?,
              versao = versao + 1, atualizado_em = ?
        WHERE instituicao_id = ? AND id = ?`,
    [agora, sessionRef, custeadoPelaEmpresa ? 1 : 0, custeadoPelaEmpresa ? appointment.convenio_ref : null, agora, instituicaoId(), appointment.id]
  );
  if (custeadoPelaEmpresa) {
    await registrarCobrancaContratual(connection, {
      agendamentoId: appointment.id, organizacao: organizationId, convenio: appointment.convenio_ref,
      sessao: sessionRef, paciente: appointment.paciente_ref, profissional: professionalId,
      inicio: new Date(fromSqlTimestamp(appointment.inicio)!), confirmadaEm: agora,
    }, appointment.valor_sessao_contrato_centavos == null ? null : Number(appointment.valor_sessao_contrato_centavos));
  }
  if (autorGestao) {
    const mudancas = diferencasDoAgendamento({ status: statusAtual }, { status: 'realizado' });
    await registrarEdicaoDaGestao(connection, organizationId, professionalId, String(appointment.id), autorGestao, agora, mudancas);
  }
  return 'completed';
}

export async function cancelAppointment(
  organizationId: string,
  professionalId: string,
  appointmentId: string,
  motivo: string
): Promise<boolean | 'completed_locked' | 'status_locked'> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    // A conclusão trava este mesmo agendamento antes de materializar a sessão.
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT a.id, a.status, a.sessao_clinica_ref, a.custeado_pela_empresa
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
        WHERE a.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
          AND a.id = ? LIMIT 1 FOR UPDATE`,
      [instituicaoId(), organizationId, professionalId, appointmentId]
    );
    const appointment = rows[0];
    if (!appointment) {
      await connection.rollback();
      return false;
    }
    if (appointment.status === 'realizado' || appointment.sessao_clinica_ref) {
      await connection.rollback();
      return 'completed_locked';
    }
    if (!['agendado', 'confirmado', 'cancelado'].includes(appointment.status)) {
      await connection.rollback();
      return 'status_locked';
    }
    // Uma nova tentativa deve poder concluir o cancelamento financeiro.
    if (appointment.status !== 'cancelado') {
      if (appointment.custeado_pela_empresa === null) await fixarCotaAntesDeCancelar(connection, appointmentId);
      await connection.execute(
        `UPDATE clinica_agendamentos
            SET status = 'cancelado', cancelado_motivo = ?,
                atualizado_em = CURRENT_TIMESTAMP(3)
          WHERE instituicao_id = ? AND id = ?`,
        [motivo, instituicaoId(), appointmentId]
      );
    }
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function rescheduleAppointmentProfessional(
  organizationId: string,
  professionalId: string,
  appointmentId: string,
  startsAtIso: string,
  endsAtIso: string,
  opcoes: { expectedVersion?: number } = {}
): Promise<'ok' | 'not_found' | 'conflict' | 'invalid' | 'duration_locked' | 'stale'> {
  const novoInicio = new Date(startsAtIso);
  const novoFim = new Date(endsAtIso);
  if (!Number.isFinite(novoInicio.getTime()) || !Number.isFinite(novoFim.getTime())
      || novoFim.getTime() <= novoInicio.getTime()) return 'invalid';
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();

    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT a.id, a.ref_core, a.profissional_id, a.inicio, a.fim, a.duracao_min, a.versao
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
        WHERE a.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
          AND (a.id = ? OR a.ref_core = ?) AND a.status IN ('agendado', 'confirmado')
        LIMIT 1 FOR UPDATE`,
      [instituicaoId(), organizationId, professionalId, appointmentId, appointmentId]
    );
    const agendamento = rows[0];
    if (!agendamento) {
      await connection.rollback();
      return 'not_found';
    }
    // Duas abas remarcando a mesma sessão leem a mesma versão. Sem a conferência,
    // a segunda moveria de novo a sessão que a primeira acabou de remarcar.
    if (opcoes.expectedVersion !== undefined && opcoes.expectedVersion !== Number(agendamento.versao)) {
      await connection.rollback();
      return 'stale';
    }
    const duracaoAtual = agendamento.fim
      ? (instanteSql(agendamento.fim).getTime() - instanteSql(agendamento.inicio).getTime()) / 60_000
      : Number(agendamento.duracao_min);
    if ((novoFim.getTime() - novoInicio.getTime()) / 60_000 !== duracaoAtual) {
      await connection.rollback();
      return 'duration_locked';
    }

    const [conflitos] = await connection.query<RowDataPacket[]>(
      `SELECT a.id FROM clinica_agendamentos a
        WHERE a.instituicao_id = ? AND a.profissional_id = ? AND a.status <> 'cancelado'
          AND a.id <> ?
          AND a.inicio < ? AND COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) > ?
        FOR UPDATE`,
      [instituicaoId(), agendamento.profissional_id, agendamento.id, novoFim, novoInicio]
    );
    if (conflitos.length > 0) {
      await connection.rollback();
      return 'conflict';
    }

    const [bloqueios] = await connection.query<RowDataPacket[]>(
      `SELECT b.id FROM clinica_agenda_bloqueios b
        WHERE b.instituicao_id = ? AND b.profissional_id = ?
          AND b.inicio < ? AND b.fim > ?
        FOR UPDATE`,
      [instituicaoId(), agendamento.profissional_id, novoFim, novoInicio]
    );
    if (bloqueios.length > 0) {
      await connection.rollback();
      return 'conflict';
    }

    await assertRescheduledFundingQuota(connection, String(agendamento.id), novoInicio);
    await connection.execute(
      `UPDATE clinica_agendamentos
          SET inicio = ?, fim = ?, status = 'agendado', versao = versao + 1, atualizado_em = CURRENT_TIMESTAMP(3)
        WHERE instituicao_id = ? AND id = ?`,
      [novoInicio, novoFim, instituicaoId(), agendamento.id]
    );

    if (novoInicio.getTime() !== instanteSql(agendamento.inicio).getTime()) {
      await resetAppointmentChargeDue(connection, String(agendamento.id), novoInicio.toISOString());
    }

    await connection.commit();
    if (novoInicio.getTime() !== instanteSql(agendamento.inicio).getTime()) {
      await concluirReagendamento({ id: String(agendamento.id),
        inicioAnterior: instanteSql(agendamento.inicio).toISOString(), inicio: novoInicio.toISOString(),
        fim: novoFim.toISOString(), versao: Number(agendamento.versao ?? 0) + 1,
      });
    }
    return 'ok';
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export interface UpdateAppointmentInput {
  startsAt?: string;
  endsAt?: string;
  expectedStartsAt?: string;
  expectedEndsAt?: string;
  expectedVersion?: number;
  modalidade?: 'online' | 'presencial' | 'telefone';
  /** Cancelar não é edição: só o fluxo de cancelamento registra o motivo, cancela a cobrança e avisa o paciente. */
  status?: 'agendado' | 'confirmado' | 'realizado';
  /** Decisão explícita desta sessão: true empresa, false paciente. */
  custeadoPelaEmpresa?: boolean;
  /** Correção administrativa do valor em centavos (§§ 7.07 e 13.02). */
  valorCentavos?: number;
}

export type ResultadoEdicaoAgendamento =
  | 'ok'
  | 'completed'
  | 'stale'
  | 'not_found'
  | 'conflict'
  /** Marcar como realizado exige o fluxo de conclusão, que cria a sessão clínica. */
  | 'requires_completion'
  /** Um atendimento já concluído não volta atrás por edição de status. */
  | 'completed_locked'
  /** Cobrança já paga ou iniciada não pode mudar de responsável. */
  | 'funding_locked'
  /** Cobrança já paga, faturada ou iniciada não pode ter o valor alterado. */
  | 'amount_locked'
  | 'funding_quota_exceeded'
  /** A conclusão pedida junto da edição não vale antes do fim do atendimento. */
  | 'not_finished'
  /** O atendimento está num status que a conclusão não aceita. */
  | 'invalid_status'
  /** Sessão cancelada não volta por edição: a cobrança dela já foi cancelada. */
  | 'cancelled_locked'
  /** Falta registrada não volta por edição: a decisão de cobrança já foi aplicada. */
  | 'no_show_locked'
  /** Mover a sessão para um horário que já passou: o paciente seria avisado de uma remarcação impossível. */
  | 'past_start'
  | 'duration_locked'
  /** Tempo livre em Avaliação sem curso que autorize duração variável (§ 6.05). */
  | 'variable_duration_not_allowed'
  | 'invalid_duration';

async function registrarEdicaoDaGestao(
  connection: PoolConnection, organizationId: string, professionalId: string, appointmentId: string,
  autor: AutorDaSessao, alteradoEm: Date, mudancas: MudancaAgendamento[]
) {
  if (!mudancas.length) return;
  try {
    await registrarAlteracaoAgendamento(connection, {
      organizacaoRef: organizationId, profissionalRef: professionalId, agendamentoId: appointmentId,
      ...autor, alteradoEm, mudancas,
    });
  } catch (error) {
    if (!tabelaDeAlteracoesAusente(error)) throw error;
    console.warn('[agenda] Trilha de alterações indisponível: aplique a migration 090.');
  }
}

export interface UpdateAppointmentOptions {
  registrarAlteracaoGestao?: AutorDaSessao;
  somenteAgendadas?: boolean;
  podeAlterarDuracao?: boolean;
  /** `false` quando os cursos do profissional não autorizam duração variável (§ 6.05): só 50 min ou 1h30. */
  duracaoVariavelPermitida?: boolean;
  /** Permite à Gestão corrigir horário/modalidade de sessões já realizadas ou canceladas (§§ 7.07 e 13.01). */
  permitirCorrecaoAdministrativa?: boolean;
  /**
   * O chamador vai concluir o atendimento logo depois desta edição.
   *
   * As condições da conclusão são verificadas aqui, dentro da mesma transação
   * que grava horário e modalidade: sem isso, uma edição para um horário futuro
   * era commitada e só então a conclusão recusava, deixando a interface avisando
   * falha sobre uma alteração que já tinha sido persistida.
   */
  concluirDepois?: boolean;
  /**
   * Correção retroativa da gestão. Quem chama precisa ter validado o papel de
   * administração. A sessão movida para o passado não gera aviso nem altera o
   * vencimento da cobrança: não há remarcação a comunicar nem prazo a acompanhar.
   */
  permitirHorarioPassado?: boolean;
}

const reais = (centavos: number) => `R$ ${(centavos / 100).toFixed(2).replace('.', ',')}`;

/** Texto do ajuste de crédito: o que a Gestão corrigiu na sessão realizada. */
function justificativaDaCorrecao(agendamento: RowDataPacket, input: UpdateAppointmentInput): string {
  const partes: string[] = [];
  const pagador = (empresa: boolean) => (empresa ? 'Empresa (convênio)' : 'Paciente');
  if (input.custeadoPelaEmpresa !== undefined && Boolean(agendamento.custeado_pela_empresa) !== input.custeadoPelaEmpresa) {
    partes.push(`responsável pelo pagamento ${pagador(Boolean(agendamento.custeado_pela_empresa))} → ${pagador(input.custeadoPelaEmpresa)}`);
  }
  if (input.valorCentavos !== undefined && agendamento.valor_centavos != null && Number(agendamento.valor_centavos) !== input.valorCentavos) {
    partes.push(`valor da sessão ${reais(Number(agendamento.valor_centavos))} → ${reais(input.valorCentavos)}`);
  }
  return `Correção administrativa da sessão${partes.length ? `: ${partes.join('; ')}` : ''}. O crédito de convênio acompanha a cobrança da empresa.`;
}

export async function updateAppointmentDetails(
  organizationId: string,
  professionalId: string,
  appointmentId: string,
  input: UpdateAppointmentInput,
  opcoes: UpdateAppointmentOptions = {},
  agora: Date = new Date()
): Promise<ResultadoEdicaoAgendamento> {
  if (!isMysqlConfigured()) {
    return 'ok';
  }
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();

    const auditarPagador = Boolean(opcoes.registrarAlteracaoGestao && input.custeadoPelaEmpresa !== undefined);
    const incluirConvenio = auditarPagador || input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined;
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT a.id, a.ref_core, a.profissional_id, a.status, a.inicio, a.fim, a.duracao_min, a.versao,
              a.modalidade, a.servico_key, a.sessao_clinica_ref, a.realizado_em, a.valor_centavos, a.pacote_id, a.custeio_aguarda_autorizacao,
              pa.ref_core AS paciente_ref, pa.convenio_ref, a.custeado_pela_empresa, a.custeio_convenio_ref
              ${incluirConvenio ? ', conv.valor_sessao_contrato_centavos' : ''}
              ${auditarPagador ? ', ' + custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' }) + ' AS pagador_efetivo' : ''}
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = p.organizacao_id
         JOIN clinica_pacientes pa ON pa.id = a.paciente_id
         ${incluirConvenio ? `LEFT JOIN clinica_convenios conv ON conv.instituicao_id = a.instituicao_id
           AND conv.organizacao_ref = o.ref_core AND conv.ref_core = COALESCE(a.custeio_convenio_ref, pa.convenio_ref)` : ''}
        WHERE a.instituicao_id = ? AND o.ref_core = ? AND p.ref_core = ?
          AND (a.id = ? OR a.ref_core = ?)
        LIMIT 1 FOR UPDATE`,
      [instituicaoId(), organizationId, professionalId, appointmentId, appointmentId]
    );
    const agendamento = rows[0];
    if (!agendamento) {
      await connection.rollback();
      return 'not_found';
    }

    if (agendamento.pacote_id || agendamento.custeio_aguarda_autorizacao) {
      // A edição de horário pode reenviar o valor vigente junto com os demais campos.
      if (agendamento.valor_centavos != null && input.valorCentavos === Number(agendamento.valor_centavos)) input = { ...input, valorCentavos: undefined };
    }
    if ((agendamento.pacote_id || agendamento.custeio_aguarda_autorizacao) && (input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined)) {
      await connection.rollback();
      return 'amount_locked';
    }
    const inicioOriginal = new Date(fromSqlTimestamp(agendamento.inicio)!);
    const fimOriginal = agendamento.fim ? new Date(fromSqlTimestamp(agendamento.fim)!)
      : new Date(inicioOriginal.getTime() + Number(agendamento.duracao_min) * 60_000);
    if ((input.expectedVersion !== undefined && input.expectedVersion !== Number(agendamento.versao))
      || (input.expectedStartsAt !== undefined && Date.parse(input.expectedStartsAt) !== inicioOriginal.getTime())
      || (input.expectedEndsAt !== undefined && Date.parse(input.expectedEndsAt) !== fimOriginal.getTime())) {
      await connection.rollback();
      return 'stale';
    }

    if (opcoes.somenteAgendadas && !['agendado', 'confirmado'].includes(String(agendamento.status))) {
      await connection.rollback();
      return 'invalid_status';
    }
    if (String(agendamento.status) === 'cancelado') {
      if (!opcoes.permitirCorrecaoAdministrativa || input.status
          || input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined) {
        await connection.rollback();
        return 'cancelled_locked';
      }
    }
    if (String(agendamento.status) === 'faltou') {
      await connection.rollback();
      return 'no_show_locked';
    }

    if (
      String(agendamento.status) === 'realizado'
      && !opcoes.permitirCorrecaoAdministrativa
      && (agendamento.sessao_clinica_ref || !opcoes.concluirDepois)
    ) {
      await connection.rollback();
      return 'completed_locked';
    }

    // A conclusão de um atendimento não é uma troca de status: ela cria a
    // sessão clínica que alimenta indicadores e faturamento, e só vale depois
    // do fim previsto. Essa transição pertence a `completeAppointment`.
    if (input.status === 'realizado') {
      await connection.rollback();
      return 'requires_completion';
    }
    if (input.status && input.status !== String(agendamento.status)
        && String(agendamento.status) === 'realizado') {
      await connection.rollback();
      return 'completed_locked';
    }
    if ((input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined)
        && String(agendamento.status) === 'realizado'
        && !opcoes.permitirCorrecaoAdministrativa) {
      await connection.rollback();
      return 'completed_locked';
    }
    if (input.valorCentavos !== undefined && !opcoes.permitirCorrecaoAdministrativa) {
      await connection.rollback();
      return 'amount_locked';
    }

    if (input.custeadoPelaEmpresa !== false && (input.startsAt || input.custeadoPelaEmpresa)) {
      const available = await appointmentFundingQuotaAvailable(connection, String(agendamento.id),
        input.startsAt ? new Date(input.startsAt) : null, input.custeadoPelaEmpresa);
      if (!available) {
        await connection.rollback();
        return 'funding_quota_exceeded';
      }
    }

    let cobrancasAtivas: RowDataPacket[] = [];
    const alteraFinanceiro = input.custeadoPelaEmpresa === true
      || (input.custeadoPelaEmpresa === false && String(agendamento.status) === 'realizado')
      || input.valorCentavos !== undefined;
    if (alteraFinanceiro) {
      const [charges] = await connection.query<RowDataPacket[]>(
        `SELECT c.ref_core, c.status, c.valor_centavos, c.fatura_convenio_ref, c.convenio_ref,
                c.provedor_ref, x.provedor_pagamento_ref,
                EXISTS(SELECT 1 FROM financeiro_pagamentos pg
                  WHERE pg.instituicao_id = c.instituicao_id
                    AND pg.organizacao_ref = c.organizacao_ref
                    AND pg.cobranca_ref = c.ref_core AND pg.status = 'confirmed') AS possui_pagamento
           FROM financeiro_cobrancas c
           LEFT JOIN financeiro_checkouts_asaas x
             ON x.instituicao_id = c.instituicao_id AND x.cobranca_ref = c.ref_core
          WHERE c.instituicao_id = ?
            AND c.sessao_ref IN (?, COALESCE(?, ?))
            AND c.status <> 'cancelled'
          FOR UPDATE`,
        [instituicaoId(), agendamento.ref_core, agendamento.sessao_clinica_ref,
          agendamento.ref_core]
      );
      const chargeLocked = charges.some((charge) =>
        Boolean(charge.possui_pagamento)
        || ['paid', 'partially_paid', 'refunded'].includes(String(charge.status))
        || Boolean(charge.fatura_convenio_ref)
        || Boolean(charge.provedor_ref)
        || Boolean(charge.provedor_pagamento_ref)
      );
      const chargeIds = charges.map((charge) => String(charge.ref_core));
      if (chargeLocked || await hasReservedChargePayment(connection, organizationId, chargeIds)) {
        await connection.rollback();
        return input.custeadoPelaEmpresa !== undefined ? 'funding_locked' : 'amount_locked';
      }
      cobrancasAtivas = charges;
      if (chargeIds.length > 0) {
        await expireUnstartedChargeCheckouts(connection, organizationId, chargeIds);
      }
      if (input.custeadoPelaEmpresa !== undefined && chargeIds.length > 0) {
        await connection.execute(
          `UPDATE financeiro_cobrancas
              SET status = 'cancelled', atualizado_em = CURRENT_TIMESTAMP(3)
            WHERE instituicao_id = ? AND sessao_ref IN (?, COALESCE(?, ?))
              AND status <> 'cancelled'`,
          [instituicaoId(), agendamento.ref_core, agendamento.sessao_clinica_ref,
            agendamento.ref_core]
        );
      } else if (input.valorCentavos !== undefined && chargeIds.length > 0) {
        await connection.execute(
          `UPDATE financeiro_cobrancas
              SET valor_centavos = ?, atualizado_em = CURRENT_TIMESTAMP(3)
            WHERE instituicao_id = ? AND sessao_ref IN (?, COALESCE(?, ?))
              AND status <> 'cancelled'`,
          [input.valorCentavos, instituicaoId(), agendamento.ref_core, agendamento.sessao_clinica_ref,
            agendamento.ref_core]
        );
      }
    }

    let novoInicio = agendamento.inicio ? inicioOriginal : null;
    let novoFim = agendamento.fim ? fimOriginal : null;
    let novoDuracao = agendamento.duracao_min ? Number(agendamento.duracao_min) : 50;

    if (input.startsAt) {
      novoInicio = new Date(input.startsAt);
      if (input.endsAt) {
        novoFim = new Date(input.endsAt);
        const duracao = (novoFim.getTime() - novoInicio.getTime()) / 60_000;
        if (!isValidAppointmentDuration(duracao)) {
          await connection.rollback();
          return 'invalid_duration';
        }
        const duracaoAtual = agendamento.fim
          ? (fimOriginal.getTime() - inicioOriginal.getTime()) / 60_000
          : Number(agendamento.duracao_min);
        if (duracao !== duracaoAtual && (agendamento.servico_key !== 'AVALIACAO' || !opcoes.podeAlterarDuracao)) {
          await connection.rollback();
          return 'duration_locked';
        }
        if (duracao !== duracaoAtual && opcoes.duracaoVariavelPermitida === false && duracao !== 50 && duracao !== 90) {
          await connection.rollback();
          return 'variable_duration_not_allowed';
        }
        novoDuracao = duracao;
      } else {
        novoFim = new Date(novoInicio.getTime() + novoDuracao * 60_000);
      }

      // O formulário sempre reenvia o horário; só a troca de horário precisa
      // apontar para o futuro. Manter o horário de uma sessão já passada
      // (ajustar modalidade, concluir) continua valendo.
      const inicioAtual = agendamento.inicio ? inicioOriginal.getTime() : Number.NaN;
      if (!opcoes.permitirHorarioPassado
          && novoInicio.getTime() !== inicioAtual && novoInicio.getTime() <= agora.getTime()) {
        await connection.rollback();
        return 'past_start';
      }

      // Conflitos de agenda (sessões canceladas não ocupam horário)
      if (String(agendamento.status) !== 'cancelado') {
        const [conflitos] = await connection.query<RowDataPacket[]>(
          `SELECT a.id FROM clinica_agendamentos a
            WHERE a.instituicao_id = ? AND a.profissional_id = ? AND a.status <> 'cancelado'
              AND a.id <> ?
              AND a.inicio < ? AND COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) > ?
            FOR UPDATE`,
          [instituicaoId(), agendamento.profissional_id, agendamento.id, novoFim, novoInicio]
        );
        if (conflitos.length > 0) {
          await connection.rollback();
          return 'conflict';
        }

        // Conflitos de bloqueio
        const [bloqueios] = await connection.query<RowDataPacket[]>(
          `SELECT b.id FROM clinica_agenda_bloqueios b
            WHERE b.instituicao_id = ? AND b.profissional_id = ?
              AND b.inicio < ? AND b.fim > ?
            FOR UPDATE`,
          [instituicaoId(), agendamento.profissional_id, novoFim, novoInicio]
        );
        if (bloqueios.length > 0) {
          await connection.rollback();
          return 'conflict';
        }
      }
    }

    if (opcoes.concluirDepois) {
      if (!['agendado', 'confirmado', 'realizado'].includes(String(agendamento.status))) {
        await connection.rollback();
        return 'invalid_status';
      }
      const fimEfetivo = novoFim ?? (novoInicio
        ? new Date(novoInicio.getTime() + novoDuracao * 60_000)
        : null);
      if (!fimEfetivo || fimEfetivo.getTime() > agora.getTime()) {
        await connection.rollback();
        return 'not_finished';
      }
    }

    const updates: string[] = ['versao = versao + 1', 'atualizado_em = CURRENT_TIMESTAMP(3)'];
    const values: (string | number | Date)[] = [];

    if (input.startsAt && novoInicio && novoFim) {
      updates.push('inicio = ?', 'fim = ?', 'duracao_min = ?');
      values.push(novoInicio, novoFim, novoDuracao);
    }

    if (input.modalidade) {
      updates.push('modalidade = ?');
      values.push(input.modalidade);
    }

    if (input.status) {
      updates.push('status = ?');
      values.push(input.status);
      if (input.status === 'agendado') {
        updates.push('realizado_em = NULL');
      }
    }

    if (input.custeadoPelaEmpresa !== undefined) {
      updates.push('custeado_pela_empresa = ?', 'custeio_convenio_ref = ?');
      values.push(input.custeadoPelaEmpresa ? 1 : 0, input.custeadoPelaEmpresa ? agendamento.convenio_ref : null);
      if (String(agendamento.status) === 'realizado') {
        updates.push('valor_contrato_pendente = 0');
      }
    }

    if (input.valorCentavos !== undefined) {
      updates.push('valor_centavos = ?');
      values.push(input.valorCentavos);
      if (String(agendamento.status) === 'realizado' && input.custeadoPelaEmpresa === undefined) {
        updates.push('valor_contrato_pendente = 0');
      }
    }

    values.push(instituicaoId(), agendamento.id);

    await connection.execute(
      `UPDATE clinica_agendamentos SET ${updates.join(', ')} WHERE instituicao_id = ? AND id = ?`,
      values
    );

    if (String(agendamento.status) === 'realizado' && agendamento.sessao_clinica_ref) {
      if (input.custeadoPelaEmpresa === true && agendamento.convenio_ref) {
        const valorContratual = input.valorCentavos
          ?? (agendamento.valor_sessao_contrato_centavos == null ? null : Number(agendamento.valor_sessao_contrato_centavos));
        await registrarCobrancaContratual(connection, {
          agendamentoId: String(agendamento.id),
          organizacao: organizationId,
          convenio: String(agendamento.convenio_ref),
          sessao: String(agendamento.sessao_clinica_ref),
          paciente: String(agendamento.paciente_ref),
          profissional: professionalId,
          inicio: novoInicio ?? inicioOriginal,
          confirmadaEm: agendamento.realizado_em ? new Date(fromSqlTimestamp(agendamento.realizado_em)!) : agora,
        }, valorContratual);
      } else if (input.custeadoPelaEmpresa === false) {
        await connection.execute(
          `UPDATE clinica_sessoes SET cobranca_ref = NULL, atualizado_em = CURRENT_TIMESTAMP(3)
            WHERE instituicao_id = ? AND organizacao_ref = ? AND ref_core = ?`,
          [instituicaoId(), organizationId, String(agendamento.sessao_clinica_ref)]
        );
      } else if (
        input.valorCentavos !== undefined
        && cobrancasAtivas.length === 0
        && Boolean(agendamento.custeado_pela_empresa)
        && (agendamento.custeio_convenio_ref || agendamento.convenio_ref)
      ) {
        await registrarCobrancaContratual(connection, {
          agendamentoId: String(agendamento.id),
          organizacao: organizationId,
          convenio: String(agendamento.custeio_convenio_ref ?? agendamento.convenio_ref),
          sessao: String(agendamento.sessao_clinica_ref),
          paciente: String(agendamento.paciente_ref),
          profissional: professionalId,
          inicio: novoInicio ?? inicioOriginal,
          confirmadaEm: agendamento.realizado_em ? new Date(fromSqlTimestamp(agendamento.realizado_em)!) : agora,
        }, input.valorCentavos);
      }
      if (input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined) {
        await reconciliarCreditoEmpresarial(connection, {
          organizationId,
          sessaoRefs: [String(agendamento.sessao_clinica_ref), String(agendamento.ref_core)],
          correcaoRef: `correcao-gestao:${String(agendamento.id)}:${Number(agendamento.versao) + 1}`,
          autorRef: opcoes.registrarAlteracaoGestao?.usuarioRef,
          justificativa: justificativaDaCorrecao(agendamento, input),
        });
      }
    }

    if (
      String(agendamento.status) === 'realizado'
      && agendamento.sessao_clinica_ref
      && (input.modalidade || (input.startsAt && novoInicio && novoFim))
    ) {
      const sessaoUpdates = ['atualizado_em = CURRENT_TIMESTAMP(3)'];
      const sessaoValues: Array<string | Date> = [];
      if (input.modalidade) {
        sessaoUpdates.push('modalidade = ?');
        sessaoValues.push(
          input.modalidade === 'presencial' ? 'in_person' : input.modalidade === 'telefone' ? 'phone' : 'video'
        );
      }
      if (input.startsAt && novoInicio && novoFim) {
        sessaoUpdates.push('inicio_previsto = ?', 'fim_previsto = ?');
        sessaoValues.push(novoInicio, novoFim);
      }
      sessaoValues.push(instituicaoId(), organizationId, String(agendamento.sessao_clinica_ref));
      await connection.execute(
        `UPDATE clinica_sessoes SET ${sessaoUpdates.join(', ')} WHERE instituicao_id = ? AND organizacao_ref = ? AND ref_core = ?`,
        sessaoValues
      );
    }

    const remarcadaParaOFuturo = Boolean(
      ['agendado', 'confirmado'].includes(String(agendamento.status))
      && input.startsAt
      && novoInicio
      && novoInicio.getTime() !== inicioOriginal.getTime()
      && novoInicio.getTime() > agora.getTime()
    );

    if (remarcadaParaOFuturo && novoInicio) {
      await resetAppointmentChargeDue(connection, String(agendamento.id), novoInicio.toISOString());
    }

    let concluida = false;
    if (opcoes.concluirDepois && opcoes.registrarAlteracaoGestao) {
      const resultado = await concluirNaTransacao(connection, organizationId, professionalId, String(agendamento.id), agora);
      if (resultado !== 'completed' && resultado !== 'already_completed') {
        await connection.rollback();
        return resultado === 'too_early' ? 'not_finished' : resultado;
      }
      concluida = resultado === 'completed';
    }

    if (opcoes.registrarAlteracaoGestao) {
      const inicio = fromSqlTimestamp(agendamento.inicio);
      const fim = fromSqlTimestamp(agendamento.fim) ?? (inicio
        ? new Date(Date.parse(inicio) + Number(agendamento.duracao_min) * 60_000).toISOString() : undefined);
      const valorAnterior = cobrancasAtivas[0]?.valor_centavos != null
        ? Number(cobrancasAtivas[0].valor_centavos)
        : agendamento.valor_centavos != null ? Number(agendamento.valor_centavos) : undefined;
      const mudancas = diferencasDoAgendamento({
        inicio, fim, modalidade: agendamento.modalidade, status: agendamento.status,
        custeadoPelaEmpresa: Boolean(agendamento.pagador_efetivo ?? agendamento.custeado_pela_empresa),
        valorCentavos: valorAnterior,
      }, {
        inicio: input.startsAt ? novoInicio?.toISOString() : undefined,
        fim: input.startsAt ? novoFim?.toISOString() : undefined,
        modalidade: input.modalidade, status: concluida ? 'realizado' : input.status,
        custeadoPelaEmpresa: input.custeadoPelaEmpresa,
        valorCentavos: input.valorCentavos,
      });
      await registrarEdicaoDaGestao(connection, organizationId, professionalId, String(agendamento.id),
        opcoes.registrarAlteracaoGestao, agora, mudancas);
    }
    await connection.commit();
    if (remarcadaParaOFuturo && novoInicio && novoFim) {
      await concluirReagendamento({ id: String(agendamento.id),
        inicioAnterior: inicioOriginal.toISOString(), inicio: novoInicio.toISOString(),
        fim: novoFim.toISOString(), versao: Number(agendamento.versao ?? 0) + 1,
      });
    }
    return concluida ? 'completed' : 'ok';
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

// ---------------------------------------------------------------------------
// Contatos da sessão — o que os avisos de WhatsApp precisam saber
// ---------------------------------------------------------------------------

export interface ContatosDaSessao {
  agendamentoId: string;
  inicio: string;
  fim: string;
  modalidade: 'presencial' | 'online' | 'telefone';
  status: string;
  pacienteNome: string;
  pacienteTelefone: string | null;
  profissionalNome: string;
  profissionalTelefone: string | null;
}

const CONTATOS_SELECT = `
  SELECT a.id, a.inicio, a.status, a.modalidade, a.duracao_min,
         COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) AS fim,
         COALESCE(pa.nome_social, pa.nome) AS paciente_nome, pa.telefone AS paciente_telefone,
         p.nome AS profissional_nome, p.telefone AS profissional_telefone
    FROM clinica_agendamentos a
    JOIN clinica_pacientes pa ON pa.id = a.paciente_id
    JOIN clinica_profissionais p ON p.id = a.profissional_id`;

function contatos(row: RowDataPacket): ContatosDaSessao {
  return {
    agendamentoId: String(row.id),
    inicio: instanteSql(row.inicio).toISOString(),
    fim: instanteSql(row.fim).toISOString(),
    modalidade: row.modalidade,
    status: String(row.status),
    pacienteNome: String(row.paciente_nome ?? 'Paciente'),
    pacienteTelefone: row.paciente_telefone ? String(row.paciente_telefone) : null,
    profissionalNome: String(row.profissional_nome ?? 'Profissional'),
    profissionalTelefone: row.profissional_telefone ? String(row.profissional_telefone) : null,
  };
}

export async function getContatosDaSessao(agendamentoId: string): Promise<ContatosDaSessao | null> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `${CONTATOS_SELECT} WHERE a.instituicao_id = ? AND a.id = ? LIMIT 1`,
    [instituicaoId(), agendamentoId]
  );
  return rows[0] ? contatos(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Fluxo público: identificação por CPF, horários livres e marcação
// ---------------------------------------------------------------------------

/** Traduz o serviço gravado na triagem para a chave canônica da agenda. */
export function resolverServicoDaTriagem(input: {
  servicoKey?: unknown;
  servico?: unknown;
  modalidade?: unknown;
}): string | undefined {
  const key = typeof input.servicoKey === 'string' ? input.servicoKey.trim().toUpperCase() : '';
  const canonicalKey = key === 'ORIENTACAO_VOCACIONAL' ? 'ORIENTACAO_PROFISSIONAL' : key;
  if (canonicalKey && CLINICAL_SERVICES.some((item) => item.key === canonicalKey)) return canonicalKey;

  const texto = `${String(input.modalidade ?? '')} ${String(input.servico ?? '')}`.toLocaleLowerCase('pt-BR');
  if (!texto.trim()) return undefined;
  if (texto.includes('casal')) return 'PSICOTERAPIA_CASAL';
  if (texto.includes('avalia')) return 'AVALIACAO';
  if (texto.includes('parental')) return 'ORIENTACAO_PARENTAL';
  if (texto.includes('vocacional') || texto.includes('profissional')) return 'ORIENTACAO_PROFISSIONAL';
  if (texto.includes('psicoterapia') || texto.includes('atendimento psicol')) return 'PSICOTERAPIA';
  return undefined;
}

/**
 * Filtra as janelas livres da grade para o serviço e público do vínculo
 * (§§ 2.03 e 7.01–7.05), evitando reservas em durações incompatíveis.
 */
export function janelasCompativeisComPaciente(
  grade: readonly JanelaDisponibilidade[],
  paciente: Pick<PacienteIdentificado, 'serviceKey' | 'publico' | 'triageMode'>
): JanelaDisponibilidade[] {
  const serviceKey = paciente.serviceKey;
  if (!serviceKey) return [...grade];
  // A forma de atendimento da triagem (ex.: FAMILIA_PARTICULAR) também indica
  // o coletivo quando o público veio genérico.
  const publico = publicoColetivo(paciente.triageMode) ? paciente.triageMode : paciente.publico;
  return grade.filter((janela) =>
    duracaoCompativelComPublico(serviceKey, janela.duracaoMin, publico, 'link'));
}

/**
 * Cruza o CPF digitado com os pacientes vinculados ao dono do link.
 *
 * É o mesmo cruzamento do checkout de pagamento: a triagem guarda o CPF, e o
 * vínculo com o profissional é o que autoriza. Um CPF válido que não é
 * paciente deste psicólogo não recebe agenda nenhuma.
 */
export async function identifyPatient(
  token: string,
  cpf: string
): Promise<PacienteIdentificado | null> {
  const cleanCpf = cpf.replace(/\D/g, '');
  const pool = getMysqlPool();
  // Menor sem CPF e casal/família se identificam pelo CPF do responsável
  // financeiro do vínculo (especificação final, 6.03, 6.04 e seção 15).
  const comResponsavel = await responsavelFinanceiroDisponivel(pool);
  const cpfResponsavel = comResponsavel ? "JSON_UNQUOTE(JSON_EXTRACT(t.responsavel_financeiro, '$.cpf'))" : 'NULL';
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT o.ref_core AS organizacao_ref, p.ref_core AS profissional_ref,
            p.id AS profissional_id, p.nome AS profissional_nome,
            p.valor_social_centavos, p.valor_sessao_centavos,
            pa.ref_core AS paciente_ref, pa.id AS paciente_id, pa.acessibilidade,
            pa.categoria_valor_sessao, pa.valor_sessao_personalizado_centavos,
            COALESCE(NULLIF(TRIM(pa.nome_social), ''), pa.nome) AS nome_paciente,
            t.modalidade AS modalidade_triagem,
            t.servico_key AS servico_key_triagem,
            t.servico AS servico_triagem,
            t.para_quem_e AS para_quem_e_triagem
       FROM clinica_profissionais p
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
       JOIN clinica_triagens_pacientes t
         ON t.instituicao_id = p.instituicao_id AND t.organizacao_ref = o.ref_core
        AND t.paciente_ref IS NOT NULL
       JOIN clinica_pacientes pa
         ON pa.instituicao_id = t.instituicao_id AND pa.ref_core = t.paciente_ref
      WHERE p.instituicao_id = ? AND p.token_link_agenda = ? AND p.ativo = 1
        AND (COALESCE(${CPF_CADASTRO_SQL}, REPLACE(REPLACE(REPLACE(t.cpf, '.', ''), '-', ''), ' ', '')) = ?
          OR ${cpfResponsavel} = ?)
        AND (pa.profissional_id = p.id OR EXISTS (
          SELECT 1 FROM clinica_pacientes_profissionais pp
           WHERE pp.paciente_id = pa.id AND pp.profissional_id = p.id
        ))
      ORDER BY t.atualizado_em DESC`,
    [instituicaoId(), token, cleanCpf || cpf, cleanCpf || cpf]
  );
  // Segundo caminho, para o paciente que já é do psicólogo mas cujo CPF está
  // no cadastro e não na triagem — promovido antes da triagem guardar CPF, ou
  // cadastrado direto pela recepção. Continua exigindo que o CPF bata **e**
  // que o vínculo com o dono do link exista: é a mesma autorização por outra
  // porta, não uma porta sem autorização.
  const [porCadastro] = await pool.query<RowDataPacket[]>(
    `SELECT o.ref_core AS organizacao_ref, p.ref_core AS profissional_ref,
            p.id AS profissional_id, p.nome AS profissional_nome,
            p.valor_social_centavos, p.valor_sessao_centavos,
            pa.ref_core AS paciente_ref, pa.id AS paciente_id, pa.acessibilidade,
            pa.categoria_valor_sessao, pa.valor_sessao_personalizado_centavos,
            COALESCE(NULLIF(TRIM(pa.nome_social), ''), pa.nome) AS nome_paciente,
            (SELECT t.modalidade FROM clinica_triagens_pacientes t
              WHERE t.instituicao_id = p.instituicao_id
                AND t.organizacao_ref = o.ref_core AND t.paciente_ref = pa.ref_core
              ORDER BY t.atualizado_em DESC LIMIT 1) AS modalidade_triagem,
            (SELECT t.servico_key FROM clinica_triagens_pacientes t
              WHERE t.instituicao_id = p.instituicao_id
                AND t.organizacao_ref = o.ref_core AND t.paciente_ref = pa.ref_core
              ORDER BY t.atualizado_em DESC LIMIT 1) AS servico_key_triagem,
            (SELECT t.servico FROM clinica_triagens_pacientes t
              WHERE t.instituicao_id = p.instituicao_id
                AND t.organizacao_ref = o.ref_core AND t.paciente_ref = pa.ref_core
              ORDER BY t.atualizado_em DESC LIMIT 1) AS servico_triagem,
            (SELECT t.para_quem_e FROM clinica_triagens_pacientes t
              WHERE t.instituicao_id = p.instituicao_id
                AND t.organizacao_ref = o.ref_core AND t.paciente_ref = pa.ref_core
              ORDER BY t.atualizado_em DESC LIMIT 1) AS para_quem_e_triagem
       FROM clinica_profissionais p
       JOIN clinica_organizacoes o ON o.id = p.organizacao_id
       JOIN clinica_pacientes pa ON pa.instituicao_id = p.instituicao_id
      WHERE p.instituicao_id = ? AND p.token_link_agenda = ? AND p.ativo = 1
        AND REPLACE(REPLACE(REPLACE(pa.documento, '.', ''), '-', ''), ' ', '') = ?
        AND (pa.profissional_id = p.id OR EXISTS (
          SELECT 1 FROM clinica_pacientes_profissionais pp
           WHERE pp.paciente_id = pa.id AND pp.profissional_id = p.id
        ))
      `,
    [instituicaoId(), token, cleanCpf || cpf]
  );
  const matches = new Map<string, RowDataPacket>();
  for (const candidate of [...rows, ...porCadastro]) {
    const id = String(candidate.paciente_id);
    if (!matches.has(id)) matches.set(id, candidate);
  }
  if (matches.size !== 1) return null;
  const row = [...matches.values()][0];
  const publico = typeof row.para_quem_e_triagem === 'string' && row.para_quem_e_triagem.trim()
    ? row.para_quem_e_triagem.trim()
    : undefined;
  const triageMode = typeof row.modalidade_triagem === 'string' && row.modalidade_triagem.trim()
    ? row.modalidade_triagem.trim()
    : undefined;

  const serviceKey = resolverServicoDaTriagem({
    servicoKey: row.servico_key_triagem,
    servico: row.servico_triagem,
    modalidade: row.modalidade_triagem,
  });
  return {
    acessibilidade: readPatientAccessibility(row.acessibilidade),
    patientRef: String(row.paciente_ref),
    patientRowId: String(row.paciente_id),
    nome: String(row.nome_paciente),
    organizationId: String(row.organizacao_ref),
    professionalId: String(row.profissional_ref),
    professionalRowId: String(row.profissional_id),
    professionalName: String(row.profissional_nome),
    serviceKey,
    publico: normalizarPublicoAlvo(publico ?? '') === 'individual'
      ? await publicoDoVinculo(String(row.organizacao_ref), String(row.paciente_ref)) : publico,
    triageMode,
    sessionAmountCents: resolvePatientSessionAmountCents({
      pricing: patientSessionPricingFromRow({
        categoria_valor_sessao: row.categoria_valor_sessao,
        valor_sessao_personalizado_centavos: row.valor_sessao_personalizado_centavos,
      }),
      triageMode: row.modalidade_triagem,
      socialAmountCents: row.valor_social_centavos,
      standardAmountCents: row.valor_sessao_centavos,
      serviceKey,
      publico: triageMode?.startsWith('FAMILIA_') ? 'Família' : publico,
      attendancePrices: serviceKey ? await precosConfigurados(String(row.organizacao_ref)) : undefined,
    }),
  };
}

async function ocupacao(
  profissionalRowId: string,
  de: Date,
  ate: Date
): Promise<IntervaloOcupado[]> {
  const pool = getMysqlPool();
  const [agendados] = await pool.query<RowDataPacket[]>(
    `SELECT a.inicio,
            COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) AS fim
       FROM clinica_agendamentos a
      WHERE a.instituicao_id = ? AND a.profissional_id = ? AND a.status <> 'cancelado'
        AND a.inicio < ? AND COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) > ?`,
    [instituicaoId(), profissionalRowId, ate, de]
  );
  const [bloqueios] = await pool.query<RowDataPacket[]>(
    `SELECT b.inicio, b.fim
       FROM clinica_agenda_bloqueios b
      WHERE b.instituicao_id = ? AND b.profissional_id = ?
        AND b.inicio < ? AND b.fim > ?`,
    [instituicaoId(), profissionalRowId, ate, de]
  );
  return [...agendados, ...bloqueios].map((row) => ({
    inicio: instanteSql(row.inicio).getTime(),
    fim: instanteSql(row.fim).getTime(),
  }));
}

export async function janelasDoProfissional(
  profissionalRowId: string,
  professionalId: string,
  connection: Pool | PoolConnection = getMysqlPool()
): Promise<JanelaDisponibilidade[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT dia_semana, hora_inicio, hora_fim, duracao_min, intervalo_min, modalidade,
            vigencia_inicio, vigencia_fim
       FROM clinica_disponibilidades
      WHERE instituicao_id = ? AND profissional_id = ?`,
    [instituicaoId(), profissionalRowId]
  );
  if (rows.length === 0) {
    const [profiles] = await connection.query<RowDataPacket[]>(
      'SELECT disponibilidade_configurada FROM clinica_profissionais WHERE instituicao_id = ? AND id = ? LIMIT 1',
      [instituicaoId(), profissionalRowId]
    );
    if (Number(profiles[0]?.disponibilidade_configurada) === 1) return [];
    return disponibilidadePadrao(professionalId, connection);
  }
  return rows.map((row) => ({
    diaSemana: Number(row.dia_semana),
    horaInicio: String(row.hora_inicio).slice(0, 5),
    horaFim: String(row.hora_fim).slice(0, 5),
    duracaoMin: Number(row.duracao_min),
    intervaloMin: Number(row.intervalo_min ?? 0),
    modalidade: row.modalidade === 'online' ? 'online' : 'presencial',
    vigenciaInicio: row.vigencia_inicio ? String(row.vigencia_inicio).slice(0, 10) : undefined,
    vigenciaFim: row.vigencia_fim ? String(row.vigencia_fim).slice(0, 10) : undefined,
  }));
}

/** Horários que o paciente pode escolher, já descontados agenda e bloqueios. */
export async function listAvailableSlots(
  paciente: PacienteIdentificado,
  de: Date,
  ate: Date,
  agora: Date = new Date()
): Promise<Slot[]> {
  const [grade, ocupados] = await Promise.all([
    janelasDoProfissional(paciente.professionalRowId, paciente.professionalId),
    ocupacao(paciente.professionalRowId, de, ate),
  ]);
  return gerarSlots(janelasCompativeisComPaciente(grade, paciente), ocupados, de, ate, agora);
}

export function publicoParaReserva(paciente: PacienteIdentificado): string | undefined {
  if (paciente.serviceKey === 'PSICOTERAPIA_CASAL') return 'Casal';
  if (paciente.triageMode?.startsWith('FAMILIA_')) return 'Família';
  return paciente.publico;
}

export type ResultadoAgendamento =
  | { ok: true; agendamentoId: string; inicio: string; fim: string; modalidade: string; linkPagamento?: string; aguardandoConvenio?: boolean }
  | { ok: false; motivo: 'INDISPONIVEL' | 'DUPLICADO' | 'PUBLICO_INCOMPATIVEL' };

export type ResultadoAgendamentos =
  | { ok: true; agendamentos: Array<Extract<ResultadoAgendamento, { ok: true }>> }
  | Extract<ResultadoAgendamento, { ok: false }>;

/**
 * Marca a sessão no horário escolhido.
 *
 * A conferência do slot roda dentro da transação e a decisão final é do índice
 * `clinica_agendamentos_slot_uq`: dois pacientes que abrirem o link no mesmo
 * segundo passam pela mesma leitura de disponibilidade, e só um sobrevive ao
 * INSERT. O erro de chave duplicada volta como horário indisponível, não como
 * falha do servidor.
 */
export async function bookAppointments(
  paciente: PacienteIdentificado,
  inicioIsos: readonly string[],
  agora: Date = new Date(),
  acessibilidade?: PatientAccessibility | null,
  usarPacote = false
): Promise<ResultadoAgendamentos> {
  if (inicioIsos.some((value) => !Number.isFinite(Date.parse(value)))) return { ok: false, motivo: 'INDISPONIVEL' };
  const uniqueStarts = [...new Set(inicioIsos.map((value) => new Date(value).toISOString()))].sort();
  if (uniqueStarts.length === 0 || uniqueStarts.length > 10) return { ok: false, motivo: 'INDISPONIVEL' };
  const parsedStarts = uniqueStarts.map((value) => new Date(value));
  if (parsedStarts.some((value) => !Number.isFinite(value.getTime()))) return { ok: false, motivo: 'INDISPONIVEL' };
  if (parsedStarts.some((value) => value.getTime() > agora.getTime() + 60 * 86_400_000)) {
    return { ok: false, motivo: 'INDISPONIVEL' };
  }
  const inicio = parsedStarts[0];
  const janelaFim = new Date(parsedStarts.at(-1)!.getTime() + 24 * 60 * 60_000);
  const slots = await listAvailableSlots(paciente, inicio, janelaFim, agora);
  const requestedSlots = uniqueStarts.map((value) => slots.find((item) => item.inicio === new Date(value).toISOString()));
  if (requestedSlots.some((slot) => !slot)) return { ok: false, motivo: 'INDISPONIVEL' };
  const selectedSlots = requestedSlots as Slot[];
  if (selectedSlots.some((slot, index) => index > 0
    && Date.parse(slot.inicio) < Date.parse(selectedSlots[index - 1].fim))) {
    return { ok: false, motivo: 'INDISPONIVEL' };
  }

  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    await travarPacienteParaReserva(connection, paciente.patientRowId);
    // Trava a linha do profissional como mutex de agenda, no mesmo espírito do
    // repositório do agregado: sem um registro estável para segurar, duas
    // transações leriam a mesma agenda vazia.
    await connection.query(
      'SELECT id FROM clinica_profissionais WHERE instituicao_id = ? AND id = ? FOR UPDATE',
      [instituicaoId(), paciente.professionalRowId]
    );

    if (!await profissionalAtendePublico(paciente.organizationId, paciente.professionalId, publicoParaReserva(paciente), connection)) {
      await connection.rollback();
      return { ok: false, motivo: 'PUBLICO_INCOMPATIVEL' };
    }

    const currentSlots = gerarSlots(
      janelasCompativeisComPaciente(
        await janelasDoProfissional(paciente.professionalRowId, paciente.professionalId, connection),
        paciente
      ),
      [],
      inicio,
      janelaFim,
      agora
    );
    if (selectedSlots.some((slot) => !currentSlots.some((current) => current.inicio === slot.inicio
      && current.fim === slot.fim && current.modalidade === slot.modalidade))) {
      await connection.rollback();
      return { ok: false, motivo: 'INDISPONIVEL' };
    }

    for (const slot of selectedSlots) {
      const params = [instituicaoId(), paciente.professionalRowId, new Date(slot.fim), new Date(slot.inicio)];
      const [conflitos] = await connection.query<RowDataPacket[]>(
        `SELECT a.id FROM clinica_agendamentos a
          WHERE a.instituicao_id = ? AND a.profissional_id = ? AND a.status <> 'cancelado'
            AND a.inicio < ? AND COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) > ? FOR UPDATE`,
        params
      );
      const [bloqueios] = await connection.query<RowDataPacket[]>(
        `SELECT b.id FROM clinica_agenda_bloqueios b
          WHERE b.instituicao_id = ? AND b.profissional_id = ? AND b.inicio < ? AND b.fim > ? FOR UPDATE`,
        params
      );
      if (conflitos.length > 0 || bloqueios.length > 0) {
        await connection.rollback();
        return { ok: false, motivo: 'INDISPONIVEL' };
      }
    }

    const [orgRows] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM clinica_organizacoes WHERE instituicao_id = ? AND ref_core = ? LIMIT 1',
      [instituicaoId(), paciente.organizationId]
    );
    if (!orgRows[0]) throw new Error('Organização do agendamento não encontrada.');
    const agendamentos: Array<Extract<ResultadoAgendamento, { ok: true }>> = [];
    for (const slot of selectedSlots) {
      const referencia = `agenda-link-${randomUUID()}`;
      const agendamentoId = rowId('agendamento', referencia);
      const tokenPagamento = randomUUID().replaceAll('-', '');
      const duracaoMin = Math.round((Date.parse(slot.fim) - Date.parse(slot.inicio)) / 60_000);
      await connection.execute(
        `INSERT INTO clinica_agendamentos
           (id, instituicao_id, ref_core, organizacao_id, paciente_id, profissional_id,
            inicio, fim, timezone, duracao_min, modalidade, servico_key, publico_atendimento, status, origem_criacao,
            origem_ref, token_pagamento_sessao, valor_centavos, versao, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agendado', 'portal', ?, ?, ?, 1,
                 CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))`,
        [agendamentoId, instituicaoId(), referencia, orgRows[0]?.id ?? null,
          paciente.patientRowId, paciente.professionalRowId, new Date(slot.inicio), new Date(slot.fim),
          FUSO_CLINICA, duracaoMin, slot.modalidade, paciente.serviceKey ?? null,
          publicoDaSessao({ serviceKey: paciente.serviceKey, duracaoMin, publicoDoVinculo: paciente.publico }) ?? null,
          referencia, tokenPagamento, paciente.sessionAmountCents]
      );
      if (usarPacote) await consumirPacote(connection, paciente.organizationId, paciente.patientRef, paciente.professionalId, agendamentoId);
      const aguardandoConvenio = !usarPacote && await reservarCotaContratual(connection, agendamentoId);
      agendamentos.push({ ...(aguardandoConvenio && { aguardandoConvenio }), ok: true, agendamentoId, inicio: slot.inicio, fim: slot.fim,
        modalidade: slot.modalidade, linkPagamento: usarPacote || aguardandoConvenio ? undefined : `/pagar/sessao/${tokenPagamento}` });
    }
    await savePatientAccessibility(paciente.organizationId, paciente.patientRef, acessibilidade, connection);
    await connection.commit();
    return { ok: true, agendamentos };
  } catch (error) {
    await connection.rollback();
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
      return { ok: false, motivo: 'DUPLICADO' };
    }
    throw error;
  } finally {
    connection.release();
  }
}

export async function bookAppointment(
  paciente: PacienteIdentificado,
  inicioIso: string,
  agora: Date = new Date()
): Promise<ResultadoAgendamento> {
  const result = await bookAppointments(paciente, [inicioIso], agora);
  return result.ok ? result.agendamentos[0] : result;
}

export interface ActivePatientAppointment {
  id: string;
  inicio: string;
  fim: string;
  modalidade: string;
  status: string;
  linkPagamento?: string;
  custeadoPelaEmpresa: boolean;
  publico?: string;
  podeReagendar: boolean;
  horasAteInicio: number;
  solicitacaoReagendamento?: RescheduleRequestSummary;
}

export async function getActiveUpcomingAppointment(
  paciente: PacienteIdentificado,
  agora: Date = new Date()
): Promise<ActivePatientAppointment | null> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT a.id, a.ref_core, a.inicio,
            COALESCE(a.fim, DATE_ADD(a.inicio, INTERVAL a.duracao_min MINUTE)) AS fim,
            a.modalidade, a.publico_atendimento, a.status, a.token_pagamento_sessao,
            ${custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' })} AS custeado,
            sr.id AS solicitacao_id, sr.numero AS solicitacao_numero,
            sr.inicio_atual AS solicitacao_inicio_atual, sr.fim_atual AS solicitacao_fim_atual,
            sr.inicio_solicitado, sr.fim_solicitado, sr.modalidade_solicitada, sr.solicitado_em
       FROM clinica_agendamentos a
       JOIN clinica_organizacoes o ON o.id = a.organizacao_id AND o.instituicao_id = a.instituicao_id
       JOIN clinica_pacientes pa ON pa.id = a.paciente_id AND pa.organizacao_id = o.id
       LEFT JOIN clinica_convenios conv ON conv.instituicao_id = a.instituicao_id
         AND conv.organizacao_ref = o.ref_core AND conv.ref_core = pa.convenio_ref
       LEFT JOIN clinica_solicitacoes_reagendamento sr
         ON sr.instituicao_id = a.instituicao_id AND sr.agendamento_id = a.id AND sr.status = 'pendente'
      WHERE a.instituicao_id = ? AND o.ref_core = ? AND a.profissional_id = ? AND a.paciente_id = ?
        AND a.status IN ('agendado', 'confirmado')
        AND a.inicio >= ?
      ORDER BY a.inicio ASC
      LIMIT 1`,
    [instituicaoId(), paciente.organizationId, paciente.professionalRowId, paciente.patientRowId, agora]
  );
  const row = rows[0];
  if (!row) return null;

  const inicioMs = instanteSql(row.inicio).getTime();
  const agoraMs = agora.getTime();
  const horasAteInicio = Math.max(0, (inicioMs - agoraMs) / (1000 * 60 * 60));
  const podeReagendar = horasAteInicio >= 2;

  return {
    id: String(row.id),
    inicio: instanteSql(row.inicio).toISOString(),
    fim: instanteSql(row.fim).toISOString(),
    modalidade: String(row.modalidade ?? 'online'),
    status: String(row.status),
    publico: row.publico_atendimento ?? undefined,
    custeadoPelaEmpresa: Boolean(Number(row.custeado)),
    linkPagamento: Number(row.custeado) === 0 && row.token_pagamento_sessao ? `/pagar/sessao/${row.token_pagamento_sessao}` : undefined,
    podeReagendar,
    horasAteInicio: Number(horasAteInicio.toFixed(1)),
    solicitacaoReagendamento: row.solicitacao_id ? {
      id: String(row.solicitacao_id), sequence: Number(row.solicitacao_numero), appointmentId: String(row.id),
      currentStartsAt: instanteSql(row.solicitacao_inicio_atual).toISOString(),
      currentEndsAt: instanteSql(row.solicitacao_fim_atual).toISOString(),
      requestedStartsAt: instanteSql(row.inicio_solicitado).toISOString(),
      requestedEndsAt: instanteSql(row.fim_solicitado).toISOString(),
      requestedModality: row.modalidade_solicitada,
      requestedAt: instanteSql(row.solicitado_em).toISOString(),
    } : undefined,
  };
}
