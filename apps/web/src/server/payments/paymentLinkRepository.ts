import 'server-only';
import { hasPendingChargeDueReset } from './sessionChargeDueQueue';

import { CPF_CADASTRO_SQL } from '@/server/persistence/mysql/patientCpfSql';

import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { getMysqlPool } from '@/server/oci/runtime';
import { custeioDoAgendamentoSql } from '@/server/persistence/mysql/custeioSql';
import {
  fromSqlTimestamp,
  instituicaoId,
  rowId,
  toSqlTimestamp,
} from '@/server/persistence/mysql/mappers';
import { descricaoFiscalDaSessao } from '@/lib/sessionReference';
import type { InterPixCharge } from '@/server/adapters/interPixAdapter';
import { allocateSettlement } from './paymentSettlement';
import { priceSessionBatch } from '@/lib/sessionBatchPayment';
import { lerResponsavelFinanceiro, pagadorDoAtendimento } from '@/lib/responsavelFinanceiro';
import {
  cpfDoResponsavelSql,
  responsavelDoPacienteSql,
  responsavelFinanceiroDisponivel,
} from '@/server/persistence/mysql/responsavelFinanceiroSql';

import { saldoAbertoSql } from './chargeDueBalance';

export class SessionChargeUnavailableError extends Error {}

/**
 * Sessão cancelada não tem o que pagar, nem falta que o profissional decidiu não
 * cobrar: a ausência de cobrança ativa é o registro dessa decisão, e sem esta
 * condição o link público criaria uma cobrança nova ao ser aberto.
 */
function sessaoAceitaPagamentoSql(a: string): string {
  return `${a}.pacote_id IS NULL AND ${a}.custeio_aguarda_autorizacao=0 AND ${a}.status <> 'cancelado'
        AND (${a}.status <> 'faltou' OR EXISTS (
          SELECT 1 FROM financeiro_cobrancas falta_fc
           WHERE falta_fc.instituicao_id = ${a}.instituicao_id
             AND falta_fc.sessao_ref IN (${a}.ref_core, COALESCE(${a}.sessao_clinica_ref, ${a}.ref_core))
             AND falta_fc.status <> 'cancelled'))`;
}

export type PaymentModality = 'social' | 'particular';

export interface ReservedCheckout {
  id: string;
  externalReference: string;
  chargeId: string;
  organizationId: string;
  patientId: string;
  patientName: string;
  patientCpf: string;
  patientPhone?: string;
  patientEmail?: string;
  amountCents: number;
  professionalName: string;
  providerPaymentId?: string;
  provider?: 'asaas' | 'inter';
  description?: string;
  sessionStart?: string;
  dueAt: string;
}

export interface SessionPaymentProfile {
  token: string;
  professionalName: string;
  sessionStart: string;
  amountCents: number;
  modality: PaymentModality;
  fundedByCompany: boolean;
  companyName?: string;
  dueAt: string;
}

export interface PayablePatientSession {
  inicio: string;
  linkPagamento: string;
  amountCents: number;
}

export interface CompanyFundedReservation {
  fundedByCompany: true;
  companyName?: string;
}

export interface ExpiredReservation { expired: true; dueAt: string; }

export type ChargeReservation = ReservedCheckout | CompanyFundedReservation | ExpiredReservation;

export interface BatchCheckout extends ReservedCheckout {
  subtotalCents: number;
  discountCents: number;
  chargeIds: string[];
  sessionStarts: string[];
}

export function isCompanyFundedReservation(value: ChargeReservation): value is CompanyFundedReservation {
  return 'fundedByCompany' in value && value.fundedByCompany === true;
}

export function isExpiredReservation(value: ChargeReservation): value is ExpiredReservation {
  return 'expired' in value && value.expired === true;
}

function modalidadeDaTriagem(value: unknown): PaymentModality {
  return String(value ?? '').toLocaleUpperCase('pt-BR').includes('SOCIAL')
    ? 'social'
    : 'particular';
}

/** Cabeçalho público do link específico, sem expor a identidade do paciente. */
export async function getSessionPaymentProfile(
  token: string
): Promise<SessionPaymentProfile | null> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT a.token_pagamento_sessao, a.inicio, COALESCE((SELECT ${saldoAbertoSql} FROM financeiro_cobrancas c
      WHERE c.instituicao_id=a.instituicao_id AND c.organizacao_ref=o.ref_core
        AND c.sessao_ref IN (a.ref_core,a.sessao_clinica_ref) AND c.status='partially_paid' LIMIT 1),a.valor_centavos) AS valor_centavos,
            p.nome AS profissional_nome, p.valor_social_centavos, p.valor_sessao_centavos,
            conv.nome AS convenio_nome,
            ${custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' })}
              AS custeado_pela_empresa,
            COALESCE((SELECT c.vence_em FROM financeiro_cobrancas c
              WHERE c.instituicao_id = a.instituicao_id AND c.organizacao_ref = o.ref_core
                AND c.sessao_ref IN (a.ref_core, COALESCE(a.sessao_clinica_ref, a.ref_core))
              ORDER BY c.criado_em DESC LIMIT 1), a.cobranca_vence_em, a.inicio) AS vence_em,
            (SELECT t.modalidade FROM clinica_triagens_pacientes t
              WHERE t.instituicao_id = a.instituicao_id
                AND t.organizacao_ref = o.ref_core AND t.paciente_ref = pa.ref_core
              ORDER BY t.atualizado_em DESC LIMIT 1) AS modalidade_triagem
       FROM clinica_agendamentos a
       JOIN clinica_profissionais p ON p.id = a.profissional_id
       JOIN clinica_organizacoes o ON o.id = a.organizacao_id
       JOIN clinica_pacientes pa ON pa.id = a.paciente_id
       LEFT JOIN clinica_convenios conv
         ON conv.instituicao_id = pa.instituicao_id AND conv.organizacao_ref = o.ref_core
        AND conv.ref_core = pa.convenio_ref
      WHERE a.instituicao_id = ? AND a.token_pagamento_sessao = ?
        AND ${sessaoAceitaPagamentoSql('a')}
      LIMIT 1`,
    [instituicaoId(), token]
  );
  const row = rows[0];
  if (!row) return null;
  const modality = modalidadeDaTriagem(row.modalidade_triagem);
  const fallback = modality === 'social' ? row.valor_social_centavos : row.valor_sessao_centavos;
  return {
    token: String(row.token_pagamento_sessao),
    professionalName: String(row.profissional_nome),
    sessionStart: fromSqlTimestamp(row.inicio)!,
    amountCents: Number(row.valor_centavos ?? fallback),
    modality,
    fundedByCompany: Boolean(row.custeado_pela_empresa),
    companyName: row.convenio_nome ? String(row.convenio_nome) : undefined,
    dueAt: fromSqlTimestamp(String(row.vence_em))!,
  };
}

/** Outras sessões abertas do mesmo vínculo, reveladas somente após confirmar o CPF. */
export async function listPayablePatientSessions(input: {
  token: string;
  cpf: string;
}): Promise<PayablePatientSession[]> {
  const comResponsavel = await responsavelFinanceiroDisponivel(getMysqlPool());
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT DISTINCT future.inicio, future.token_pagamento_sessao, future.valor_centavos,
            COALESCE(c.status, 'pending') AS cobranca_status
       FROM clinica_agendamentos anchor
       JOIN clinica_pacientes pa ON pa.id = anchor.paciente_id
       JOIN clinica_agendamentos future
         ON future.instituicao_id = anchor.instituicao_id
        AND future.paciente_id = anchor.paciente_id
        AND future.profissional_id = anchor.profissional_id
       JOIN clinica_organizacoes org ON org.id = future.organizacao_id
       LEFT JOIN clinica_convenios conv
         ON conv.instituicao_id = pa.instituicao_id
        AND conv.organizacao_ref = org.ref_core AND conv.ref_core = pa.convenio_ref
       LEFT JOIN financeiro_cobrancas c
         ON c.instituicao_id = future.instituicao_id AND c.sessao_ref = future.ref_core
      WHERE anchor.instituicao_id = ? AND anchor.token_pagamento_sessao = ? AND ${sessaoAceitaPagamentoSql('anchor')}
        AND (REPLACE(REPLACE(REPLACE(COALESCE(pa.documento, ''), '.', ''), '-', ''), ' ', '') = ?
          OR (${CPF_CADASTRO_SQL} IS NULL AND EXISTS (SELECT 1 FROM clinica_triagens_pacientes t
            JOIN clinica_organizacoes o ON o.id = anchor.organizacao_id
            WHERE t.instituicao_id = anchor.instituicao_id AND t.organizacao_ref = o.ref_core
              AND t.paciente_ref = pa.ref_core
              AND REPLACE(REPLACE(REPLACE(COALESCE(t.cpf, ''), '.', ''), '-', ''), ' ', '') = ?))
          -- Responsável financeiro do vínculo (6.03 e 6.04) também se identifica.
          OR ${cpfDoResponsavelSql(comResponsavel, 'pa', 'org')} = ?)
        AND future.status IN ('agendado', 'confirmado') AND future.inicio >= UTC_TIMESTAMP(3)
        AND future.token_pagamento_sessao IS NOT NULL
        AND ${custeioDoAgendamentoSql({ agendamento: 'future', paciente: 'pa', convenio: 'conv' })} = 0
        AND (c.status IS NULL OR c.status IN ('draft', 'pending'))
      ORDER BY future.inicio LIMIT 10`,
    [instituicaoId(), input.token, input.cpf, input.cpf, input.cpf]
  );
  return rows.map((row) => ({ inicio: fromSqlTimestamp(row.inicio)!,
    linkPagamento: `/pagar/sessao/${String(row.token_pagamento_sessao)}`,
    amountCents: Number(row.valor_centavos) }));
}

/**
 * Reserva a cobrança da sessão exata indicada pelo token.
 *
 * Diferente do link permanente, não procura "a última pendência" do paciente:
 * data, hora, checkout e futura NFS-e permanecem presos ao mesmo agendamento.
 */
export async function reserveAppointmentCharge(input: {
  token: string;
  cpf: string;
}, batch = false): Promise<ChargeReservation | null> {
  const connection = await getMysqlPool().getConnection();
  try {
    const comResponsavel = await responsavelFinanceiroDisponivel(connection);
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT a.ref_core AS agendamento_ref, a.sessao_clinica_ref, a.inicio, a.valor_centavos, a.cobranca_vence_em,
              ${responsavelDoPacienteSql(comResponsavel)} AS responsavel_financeiro,
              o.ref_core AS organizacao_ref, p.ref_core AS profissional_ref,
              p.nome AS profissional_nome, p.valor_social_centavos, p.valor_sessao_centavos,
              pa.ref_core AS paciente_ref, COALESCE(pa.nome_social, pa.nome) AS paciente_nome,
              conv.nome AS convenio_nome,
              ${custeioDoAgendamentoSql({ agendamento: 'a', paciente: 'pa', convenio: 'conv' })}
                AS custeado_pela_empresa,
              COALESCE(${CPF_CADASTRO_SQL}, (SELECT t.cpf FROM clinica_triagens_pacientes t
                WHERE t.instituicao_id = a.instituicao_id AND t.organizacao_ref = o.ref_core
                  AND t.paciente_ref = pa.ref_core AND t.cpf IS NOT NULL
                ORDER BY t.atualizado_em DESC LIMIT 1)) AS paciente_cpf,
              COALESCE(pa.telefone, (SELECT t.telefone FROM clinica_triagens_pacientes t
                WHERE t.instituicao_id = a.instituicao_id AND t.organizacao_ref = o.ref_core
                  AND t.paciente_ref = pa.ref_core
                ORDER BY t.atualizado_em DESC LIMIT 1)) AS paciente_telefone,
              COALESCE(pa.email, (SELECT t.email FROM clinica_triagens_pacientes t
                WHERE t.instituicao_id = a.instituicao_id AND t.organizacao_ref = o.ref_core
                  AND t.paciente_ref = pa.ref_core AND t.email IS NOT NULL
                ORDER BY t.atualizado_em DESC LIMIT 1)) AS paciente_email,
              (SELECT t.modalidade FROM clinica_triagens_pacientes t
                WHERE t.instituicao_id = a.instituicao_id AND t.organizacao_ref = o.ref_core
                  AND t.paciente_ref = pa.ref_core
                ORDER BY t.atualizado_em DESC LIMIT 1) AS modalidade_triagem
         FROM clinica_agendamentos a
         JOIN clinica_profissionais p ON p.id = a.profissional_id
         JOIN clinica_organizacoes o ON o.id = a.organizacao_id
         JOIN clinica_pacientes pa ON pa.id = a.paciente_id
         LEFT JOIN clinica_convenios conv
           ON conv.instituicao_id = pa.instituicao_id AND conv.organizacao_ref = o.ref_core
          AND conv.ref_core = pa.convenio_ref
        WHERE a.instituicao_id = ? AND a.token_pagamento_sessao = ?
          AND ${sessaoAceitaPagamentoSql('a')}
          AND (
            REPLACE(REPLACE(REPLACE(COALESCE(pa.documento, ''), '.', ''), '-', ''), ' ', '') = ?
            OR (${CPF_CADASTRO_SQL} IS NULL AND EXISTS (
              SELECT 1 FROM clinica_triagens_pacientes tc
               WHERE tc.instituicao_id = a.instituicao_id
                 AND tc.organizacao_ref = o.ref_core AND tc.paciente_ref = pa.ref_core
                 AND REPLACE(REPLACE(REPLACE(COALESCE(tc.cpf, ''), '.', ''), '-', ''), ' ', '') = ?
            ))
            OR ${cpfDoResponsavelSql(comResponsavel)} = ?
          )
        LIMIT 1 FOR UPDATE`,
      [instituicaoId(), input.token, input.cpf, input.cpf, input.cpf]
    );
    const appointment = rows[0];
    if (!appointment) {
      await connection.rollback();
      return null;
    }
    if (Boolean(appointment.custeado_pela_empresa)) {
      await connection.commit();
      return {
        fundedByCompany: true,
        companyName: appointment.convenio_nome ? String(appointment.convenio_nome) : undefined,
      };
    }

    const modality = modalidadeDaTriagem(appointment.modalidade_triagem);
    const fallback = modality === 'social'
      ? appointment.valor_social_centavos
      : appointment.valor_sessao_centavos;
    const amountCents = Number(appointment.valor_centavos ?? fallback);
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new Error('O valor desta sessão não está configurado no perfil profissional.');
    }
    const sessionStart = fromSqlTimestamp(String(appointment.inicio));
    if (!sessionStart) throw new Error('Início da sessão inválido.');
    const description = descricaoFiscalDaSessao(sessionStart);

    const [chargeRows] = await connection.query<RowDataPacket[]>(
      `SELECT c.ref_core AS cobranca_ref, c.vence_em, c.status AS cobranca_status, ${saldoAbertoSql} AS saldo_centavos,
              x.id AS checkout_ref, x.referencia_externa, x.provedor_pagamento_ref,
              x.provedor AS checkout_provedor
         FROM financeiro_cobrancas c
         LEFT JOIN financeiro_checkouts_asaas x
           ON x.instituicao_id = c.instituicao_id AND x.cobranca_ref = c.ref_core
        WHERE c.instituicao_id = ? AND c.organizacao_ref = ?
          AND c.sessao_ref IN (?, ?)
          AND c.status <> 'cancelled'
        ORDER BY c.criado_em DESC LIMIT 1 FOR UPDATE`,
      [instituicaoId(), appointment.organizacao_ref, appointment.agendamento_ref,
        appointment.sessao_clinica_ref ?? appointment.agendamento_ref]
    );

    if (chargeRows[0]?.cobranca_ref && await hasPendingChargeDueReset(connection, [String(chargeRows[0].cobranca_ref)])) {
      throw new SessionChargeUnavailableError('A cobrança está sendo atualizada após a remarcação. Tente novamente em instantes.');
    }

    const parcial = chargeRows[0]?.cobranca_status === 'partially_paid';
    const saldo = parcial ? Number(chargeRows[0]?.saldo_centavos) : amountCents;
    if (['paid', 'refunded'].includes(String(chargeRows[0]?.cobranca_status)) || !Number.isSafeInteger(saldo) || saldo <= 0
      || (parcial && (batch || (chargeRows[0]?.provedor_pagamento_ref && chargeRows[0]?.checkout_provedor !== 'inter')))) {
      throw new SessionChargeUnavailableError(
        chargeRows[0]?.cobranca_status === 'paid'
          ? 'Esta sessão já está paga. Não é necessário pagar novamente.'
          : 'Esta cobrança já possui pagamento ou estorno. Fale com a clínica para conferir o saldo.'
      );
    }

    let chargeRef = chargeRows[0]?.cobranca_ref
      ? String(chargeRows[0].cobranca_ref)
      : undefined;
    const chargeDueAt = chargeRows[0]?.vence_em
      ? fromSqlTimestamp(String(chargeRows[0].vence_em))!
      : (appointment.cobranca_vence_em ? fromSqlTimestamp(appointment.cobranca_vence_em) : undefined) ?? sessionStart;
    if (Date.parse(chargeDueAt) <= Date.now() || chargeRows[0]?.cobranca_status === 'overdue') {
      await connection.rollback();
      return { expired: true, dueAt: chargeDueAt };
    }
    if (!chargeRef) {
      chargeRef = `charge-session-${randomUUID()}`;
      const billingSessionRef = String(appointment.agendamento_ref);
      await connection.execute(
        `INSERT INTO financeiro_cobrancas
           (id, instituicao_id, organizacao_ref, ref_core, sessao_ref, paciente_ref,
            profissional_ref, emitida_em, vence_em, valor_centavos, status,
            descricao, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?,
                 CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))`,
        [rowId('cobranca', chargeRef), instituicaoId(), appointment.organizacao_ref,
          chargeRef, billingSessionRef, appointment.paciente_ref,
          appointment.profissional_ref, toSqlTimestamp(new Date().toISOString()),
          toSqlTimestamp(chargeDueAt), amountCents, description]
      );
    }

    if (!batch) {
      const [grouped] = await connection.query<RowDataPacket[]>(
        `SELECT cobranca_ref FROM financeiro_checkout_cobrancas
          WHERE instituicao_id = ? AND cobranca_ref = ? LIMIT 1 FOR UPDATE`,
        [instituicaoId(), chargeRef]
      );
      if (grouped.length) throw new Error('Esta sessão já está incluída em um pagamento agrupado. Utilize o pagamento gerado para o grupo.');
    }

    const checkoutId = chargeRows[0]?.checkout_ref
      ? String(chargeRows[0].checkout_ref)
      : randomUUID();
    const externalReference = chargeRows[0]?.referencia_externa
      ? String(chargeRows[0].referencia_externa)
      : `VM-${checkoutId.replaceAll('-', '')}`;
    if (!chargeRows[0]?.checkout_ref) {
      await connection.execute(
        `INSERT INTO financeiro_checkouts_asaas
           (id, instituicao_id, organizacao_ref, cobranca_ref, modalidade, referencia_externa)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [rowId('checkout', checkoutId), instituicaoId(), appointment.organizacao_ref,
          chargeRef, modality, externalReference]
      );
    }
    if (appointment.sessao_clinica_ref) {
      await connection.execute(
        `UPDATE clinica_sessoes
            SET cobranca_ref = ?, atualizado_em = CURRENT_TIMESTAMP(3)
          WHERE instituicao_id = ? AND organizacao_ref = ? AND ref_core = ?
            AND cobranca_ref IS NULL`,
        [chargeRef, instituicaoId(), appointment.organizacao_ref,
          appointment.sessao_clinica_ref]
      );
    }

    await connection.commit();
    // Com responsável financeiro, é ele o cliente do Asaas e o devedor do Pix —
    // nome, CPF, e-mail e telefone juntos, nunca misturados com os do paciente.
    const pagador = pagadorDoAtendimento({
      nome: String(appointment.paciente_nome),
      cpf: appointment.paciente_cpf ? String(appointment.paciente_cpf).replace(/\D/g, '') : undefined,
      telefone: appointment.paciente_telefone ? String(appointment.paciente_telefone) : undefined,
      email: appointment.paciente_email ? String(appointment.paciente_email) : undefined,
    }, lerResponsavelFinanceiro(appointment.responsavel_financeiro));
    return {
      id: checkoutId,
      externalReference,
      chargeId: chargeRef,
      organizationId: String(appointment.organizacao_ref),
      patientId: String(appointment.paciente_ref),
      patientName: pagador.nome,
      patientCpf: pagador.cpf ?? '',
      patientPhone: pagador.telefone,
      patientEmail: pagador.email,
      amountCents: saldo,
      professionalName: String(appointment.profissional_nome),
      providerPaymentId: chargeRows[0]?.provedor_pagamento_ref
        ? String(chargeRows[0].provedor_pagamento_ref)
        : undefined,
      provider: ['asaas', 'inter'].includes(String(chargeRows[0]?.checkout_provedor))
        ? chargeRows[0].checkout_provedor as 'asaas' | 'inter'
        : undefined,
      description,
      sessionStart,
      dueAt: chargeDueAt,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Monta um checkout único sem perder a alocação de cada sessão no razão financeiro. */
export async function reserveAppointmentChargeBatch(input: {
  tokens: readonly string[];
  cpf: string;
}): Promise<BatchCheckout> {
  const tokens = [...new Set(input.tokens)];
  if (tokens.length < 2 || tokens.length > 10) throw new SessionChargeUnavailableError('Selecione entre 2 e 10 sessões.');
  const reservations: ReservedCheckout[] = [];
  for (const token of tokens) {
    const reservation = await reserveAppointmentCharge({ token, cpf: input.cpf }, true);
    if (!reservation || isCompanyFundedReservation(reservation)) throw new SessionChargeUnavailableError('Uma das sessões não possui cobrança individual.');
    if (isExpiredReservation(reservation)) throw new SessionChargeUnavailableError('O prazo de uma das cobranças selecionadas terminou.');
    reservations.push(reservation);
  }
  let first = reservations[0];
  if (reservations.some((item) => item.patientId !== first.patientId || item.organizationId !== first.organizationId)) {
    throw new SessionChargeUnavailableError('As sessões precisam pertencer ao mesmo paciente e à mesma clínica.');
  }
  let pricing = priceSessionBatch(reservations.map((item) => ({
    sessionStart: item.sessionStart!, amountCents: item.amountCents,
  })));
  const dueAt = reservations.map((item) => item.dueAt).sort()[0];
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    // As reservas individuais já liberaram suas transações. A baixa manual e
    // a troca de custeio podem ter alterado uma cobrança desde então.
    const [currentCharges] = await connection.query<RowDataPacket[]>(
      `SELECT ref_core, status, vence_em FROM financeiro_cobrancas
        WHERE instituicao_id = ? AND organizacao_ref = ? AND ref_core IN (?)
        ORDER BY ref_core FOR UPDATE`,
      [instituicaoId(), first.organizationId, reservations.map((item) => item.chargeId)],
    );
    if (currentCharges.length !== reservations.length || currentCharges.some((charge) =>
      !['draft', 'pending'].includes(String(charge.status))
      || Date.parse(fromSqlTimestamp(String(charge.vence_em)) ?? '') <= Date.now())) {
      throw new SessionChargeUnavailableError('Uma das cobranças foi alterada. Atualize as sessões antes de gerar o pagamento agrupado.');
    }
    if (await hasPendingChargeDueReset(connection, reservations.map((item) => item.chargeId))) {
      throw new SessionChargeUnavailableError('Uma das cobranças está sendo atualizada após a remarcação.');
    }
    const [existingMappings] = await connection.query<RowDataPacket[]>(
      `SELECT referencia_externa FROM financeiro_checkout_cobrancas
        WHERE instituicao_id = ? AND cobranca_ref IN (?) FOR UPDATE`,
      [instituicaoId(), reservations.map((item) => item.chargeId)]
    );
    if (existingMappings.length) {
      const references = new Set(existingMappings.map((row) => String(row.referencia_externa)));
      const anchor = reservations.find((item) => references.has(item.externalReference));
      if (references.size !== 1 || !anchor) {
        throw new SessionChargeUnavailableError('Uma das sessões já está incluída em outro pagamento agrupado. Utilize o grupo original.');
      }
      first = anchor;
    }
    if (reservations.some((item) => item !== first && (item.provider || item.providerPaymentId))) {
      throw new SessionChargeUnavailableError('Uma das sessões já possui um pagamento iniciado.');
    }
    const [groupMappings] = await connection.query<RowDataPacket[]>(
      `SELECT cobranca_ref, valor_centavos FROM financeiro_checkout_cobrancas
        WHERE instituicao_id = ? AND referencia_externa = ? FOR UPDATE`,
      [instituicaoId(), first.externalReference]
    );
    if (groupMappings.length) {
      if (groupMappings.length !== reservations.length || reservations.some((item) =>
        !groupMappings.some((row) => String(row.cobranca_ref) === item.chargeId))) {
        throw new SessionChargeUnavailableError('Este pagamento agrupado já foi reservado com outra seleção. Utilize o grupo original.');
      }
      // A retomada preserva o rateio original, inclusive com os tokens em outra ordem.
      const amounts = reservations.map((item) => Number(groupMappings.find((row) =>
        String(row.cobranca_ref) === item.chargeId)!.valor_centavos));
      const amountCents = amounts.reduce((sum, value) => sum + value, 0);
      pricing = { ...pricing, amounts, amountCents, discountCents: pricing.subtotalCents - amountCents };
    } else if (first.provider || first.providerPaymentId) {
      throw new SessionChargeUnavailableError('Uma das sessões já possui um pagamento individual iniciado.');
    }
    for (const [index, item] of reservations.entries()) {
      await connection.execute(
        `INSERT INTO financeiro_checkout_cobrancas
           (instituicao_id, referencia_externa, cobranca_ref, valor_centavos)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE valor_centavos = VALUES(valor_centavos)`,
        [instituicaoId(), first.externalReference, item.chargeId, pricing.amounts[index]]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
  return {
    ...first,
    amountCents: pricing.amountCents,
    subtotalCents: pricing.subtotalCents,
    discountCents: pricing.discountCents,
    dueAt,
    chargeIds: reservations.map((item) => item.chargeId),
    sessionStarts: reservations.map((item) => item.sessionStart!).sort(),
    description: `${reservations.length} sessões de Psicoterapia - ${first.professionalName}`,
  };
}

export async function bindBatchProviderPayment(
  checkout: BatchCheckout,
  providerPaymentId: string,
  provider: 'asaas' | 'inter'
): Promise<void> {
  await getMysqlPool().execute(
    `UPDATE financeiro_checkouts_asaas
        SET provedor_pagamento_ref = ?, provedor = ?, status = IF(status IN ('paid', 'refunded'), status, 'pending'), erro_codigo = NULL
      WHERE instituicao_id = ? AND referencia_externa = ?`,
    [providerPaymentId, provider, instituicaoId(), checkout.externalReference]
  );
}

export interface PagamentoRecebido {
  ref: string;
  patientName: string;
  amountCents: number;
  receivedAt: string;
  method: string;
}

/**
 * Pagamentos conciliados dos pacientes de um profissional.
 *
 * Alimenta o sino. A conciliação já grava o fato em `financeiro_pagamentos`
 * quando o webhook do Asaas chega, então o aviso é derivado dessa linha em vez
 * de escrito por um segundo caminho — a mesma escolha que o resto das
 * notificações faz, e a razão pela qual "seu paciente pagou" não pode aparecer
 * para uma cobrança que foi estornada depois.
 */
export async function listRecentConfirmedPayments(
  organizationId: string,
  professionalId: string,
  desde: Date
): Promise<PagamentoRecebido[]> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT g.ref_core, g.recebido_em, g.valor_centavos, g.forma,
            COALESCE(pa.nome_social, pa.nome) AS paciente_nome
       FROM financeiro_pagamentos g
       JOIN financeiro_cobrancas c
         ON c.instituicao_id = g.instituicao_id AND c.ref_core = g.cobranca_ref
       LEFT JOIN clinica_pacientes pa
         ON pa.instituicao_id = c.instituicao_id AND pa.ref_core = c.paciente_ref
      WHERE g.instituicao_id = ? AND g.organizacao_ref = ? AND c.profissional_ref = ?
        AND g.status = 'confirmed' AND g.recebido_em >= ?
      ORDER BY g.recebido_em DESC
      LIMIT 40`,
    [instituicaoId(), organizationId, professionalId, desde]
  );
  return rows.map((row) => ({
    ref: String(row.ref_core),
    patientName: String(row.paciente_nome ?? 'Paciente'),
    amountCents: Number(row.valor_centavos),
    receivedAt: fromSqlTimestamp(row.recebido_em)!,
    method: String(row.forma ?? 'other'),
  }));
}

export interface CobrancaVencida {
  chargeId: string;
  patientName: string;
  amountCents: number;
  dueAt: string;
  sessionStartsAt?: string;
}

/**
 * Cobranças individuais vencidas para avisar o psicólogo antes ou depois da sessão.
 * Sessões custeadas por convênio ficam fora para não sugerir cobrança ao paciente.
 */
export async function listOverdueChargesForProfessional(
  organizationId: string,
  professionalId: string,
  desde: Date
): Promise<CobrancaVencida[]> {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT c.ref_core, c.valor_centavos, c.vence_em, a.inicio AS sessao_inicio,
            COALESCE(pa.nome_social, pa.nome) AS paciente_nome
       FROM financeiro_cobrancas c
       LEFT JOIN clinica_organizacoes o
         ON o.instituicao_id = c.instituicao_id AND o.ref_core = c.organizacao_ref
       LEFT JOIN clinica_pacientes pa
         ON pa.instituicao_id = c.instituicao_id AND pa.ref_core = c.paciente_ref
       LEFT JOIN clinica_agendamentos a
         ON a.instituicao_id = c.instituicao_id AND a.organizacao_id = o.id
        AND c.sessao_ref IN (a.ref_core, COALESCE(a.sessao_clinica_ref, a.ref_core))
      WHERE c.instituicao_id = ? AND c.organizacao_ref = ? AND c.profissional_ref = ?
        AND c.status = 'overdue' AND c.convenio_ref IS NULL AND c.fatura_convenio_ref IS NULL
        AND c.vence_em >= ? AND (a.status IS NULL OR a.status <> 'cancelado')
      ORDER BY c.vence_em DESC
      LIMIT 40`,
    [instituicaoId(), organizationId, professionalId, desde]
  );
  return rows.map((row) => ({
    chargeId: String(row.ref_core),
    patientName: String(row.paciente_nome ?? 'Paciente'),
    amountCents: Number(row.valor_centavos),
    dueAt: fromSqlTimestamp(row.vence_em)!,
    sessionStartsAt: row.sessao_inicio ? fromSqlTimestamp(row.sessao_inicio) : undefined,
  }));
}

export async function bindProviderPayment(
  checkout: ReservedCheckout,
  providerPaymentId: string,
  method: 'pix' | 'card' | 'other',
  provider: 'asaas' | 'inter' = 'asaas'
): Promise<void> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE financeiro_checkouts_asaas
          SET provedor_pagamento_ref = ?, provedor = ?, status = IF(status IN ('paid', 'refunded'), status, 'pending'), erro_codigo = NULL
        WHERE instituicao_id = ? AND referencia_externa = ?`,
      [providerPaymentId, provider, instituicaoId(), checkout.externalReference]
    );
    await connection.execute(
      `UPDATE financeiro_cobrancas
          SET provedor_ref = ?, forma_pagamento = ?, atualizado_em = CURRENT_TIMESTAMP(3)
        WHERE instituicao_id = ? AND ref_core = ? AND provedor_ref IS NULL`,
      [providerPaymentId, method, instituicaoId(), checkout.chargeId]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Reserva atomicamente o provedor antes de qualquer chamada externa. */
export async function claimCheckoutProvider(
  externalReference: string,
  requested: 'asaas' | 'inter'
): Promise<'asaas' | 'inter'> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE financeiro_checkouts_asaas SET provedor = ?
        WHERE instituicao_id = ? AND referencia_externa = ? AND provedor IS NULL
          AND provedor_pagamento_ref IS NULL AND status IN ('creating', 'pending')`,
      [requested, instituicaoId(), externalReference]
    );
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT provedor, status, cobranca_ref FROM financeiro_checkouts_asaas
        WHERE instituicao_id = ? AND referencia_externa = ? LIMIT 1 FOR UPDATE`,
      [instituicaoId(), externalReference]
    );
    if (!rows[0] || !['creating', 'pending'].includes(String(rows[0].status))) {
      throw new SessionChargeUnavailableError('Este checkout não está mais disponível. Atualize a página.');
    }
    if (await hasPendingChargeDueReset(connection, [String(rows[0].cobranca_ref)])) {
      throw new SessionChargeUnavailableError('A cobrança está sendo atualizada após a remarcação.');
    }
    const provider = String(rows[0]?.provedor ?? '');
    if (provider !== 'asaas' && provider !== 'inter') {
      throw new Error('Não foi possível reservar o provedor deste checkout.');
    }
    await connection.commit();
    return provider;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function providerCharges(connection: PoolConnection, providerPaymentId: string): Promise<RowDataPacket[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT DISTINCT c.organizacao_ref, c.ref_core,
            (SELECT k.id FROM financeiro_pacotes k WHERE k.instituicao_id=c.instituicao_id
              AND k.organizacao_ref=c.organizacao_ref AND k.cobranca_ref=c.ref_core) AS pacote_id,
            EXISTS(SELECT 1 FROM financeiro_pacotes k JOIN financeiro_pacote_divergencias d ON d.pacote_id=k.id
              WHERE k.instituicao_id=c.instituicao_id AND k.organizacao_ref=c.organizacao_ref AND k.cobranca_ref=c.ref_core) AS pacote_divergente,
            COALESCE(m.valor_centavos, c.valor_centavos) AS valor_centavos,
            c.valor_centavos - COALESCE(m.valor_centavos, c.valor_centavos) AS desconto_centavos
       FROM financeiro_cobrancas c
       LEFT JOIN financeiro_checkout_cobrancas m
         ON m.instituicao_id = c.instituicao_id AND m.cobranca_ref = c.ref_core
       LEFT JOIN financeiro_checkouts_asaas x
         ON x.instituicao_id = m.instituicao_id AND x.referencia_externa = m.referencia_externa
      WHERE c.instituicao_id = ? AND (c.provedor_ref = ? OR x.provedor_pagamento_ref = ?)
      ORDER BY c.ref_core FOR UPDATE`,
    [instituicaoId(), providerPaymentId, providerPaymentId]
  );
  return rows;
}

async function recordBatchDiscount(connection: PoolConnection, charge: RowDataPacket, receivedAt: string) {
  if (Number(charge.desconto_centavos) <= 0 || !charge.desconto_centavos) return;
  const ref = `batch-discount-${charge.ref_core}`;
  await connection.execute(
    `INSERT INTO financeiro_descontos
       (id, instituicao_id, organizacao_ref, ref_core, cobranca_ref, valor_centavos,
        motivo, aplicado_em, criado_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE valor_centavos = VALUES(valor_centavos)`,
    [rowId('desconto', ref), instituicaoId(), charge.organizacao_ref, ref, charge.ref_core,
      Number(charge.desconto_centavos), '10%: pagamento único de 4 ou mais sessões do mês vigente',
      toSqlTimestamp(receivedAt), 'checkout-publico']
  );
}

export async function reconcileInterPix(input: {
  eventId: string;
  txid: string;
  endToEndId: string;
  amountCents: number;
  receivedAt: string;
}): Promise<'processed' | 'duplicate' | 'unknown'> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const chargeRows = await providerCharges(connection, input.txid);
    if (chargeRows.length === 0) { await connection.rollback(); return 'unknown'; }
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM financeiro_webhooks_inter
        WHERE instituicao_id = ? AND evento_ref = ? LIMIT 1`,
      [instituicaoId(), input.eventId]
    );
    if (existing[0]) { await connection.rollback(); return 'duplicate'; }
    await connection.execute(
      `INSERT INTO financeiro_webhooks_inter
         (id, instituicao_id, evento_ref, txid, end_to_end_id)
       VALUES (?, ?, ?, ?, ?)`,
      [rowId('inter_event', input.eventId), instituicaoId(), input.eventId,
        input.txid, input.endToEndId]
    );
    const pacote = chargeRows.find(row => row.pacote_id);
    if (pacote && (pacote.pacote_divergente || chargeRows.length !== 1 || Number(pacote.valor_centavos) !== input.amountCents)) {
      await connection.execute(`INSERT INTO financeiro_pacote_divergencias
        (pacote_id,evento_ref,recebido_centavos,recebido_em) VALUES (?,?,?,?)`,
      [pacote.pacote_id, input.eventId, input.amountCents, toSqlTimestamp(input.receivedAt)]);
      await connection.commit();
      return 'processed';
    }
    const { allocations, fullyPaid } = await allocateSettlement(connection, chargeRows,
      input.amountCents, 'inter', input.endToEndId);
    for (const allocation of allocations) {
      const charge = chargeRows.find((row) => String(row.ref_core) === allocation.reference)!;
      await recordBatchDiscount(connection, charge, input.receivedAt);
      const paymentRef = `inter-${input.endToEndId}-${charge.ref_core}`;
      const transactionRef = chargeRows.length === 1 ? input.endToEndId : `${input.endToEndId}:${charge.ref_core}`;
      await connection.execute(
        `INSERT INTO financeiro_pagamentos
           (id, instituicao_id, organizacao_ref, ref_core, cobranca_ref, recebido_em,
            valor_centavos, forma, status, provedor, provedor_transacao_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pix', 'confirmed', 'inter', ?)
         ON DUPLICATE KEY UPDATE recebido_em = VALUES(recebido_em), valor_centavos = VALUES(valor_centavos), status = 'confirmed'`,
        [rowId('pagamento', paymentRef), instituicaoId(), charge.organizacao_ref, paymentRef,
          charge.ref_core, toSqlTimestamp(input.receivedAt), allocation.amountCents, transactionRef]
      );
      await connection.execute(
        `UPDATE financeiro_cobrancas SET status = ?, forma_pagamento = 'pix', atualizado_em = CURRENT_TIMESTAMP(3)
          WHERE instituicao_id = ? AND ref_core = ?`,
        [allocation.fullyPaid ? 'paid' : 'partially_paid', instituicaoId(), charge.ref_core]
      );
    }
    await connection.execute(
      `UPDATE financeiro_checkouts_asaas SET status = ?
        WHERE instituicao_id = ? AND provedor = 'inter' AND provedor_pagamento_ref = ?`,
      [fullyPaid ? 'paid' : 'pending', instituicaoId(), input.txid]
    );
    await connection.commit();
    return 'processed';
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Recupera a conciliação quando o callback não chegou, mas uma consulta
 * autenticada ao Inter já devolve a cobrança como concluída.
 */
export async function reconcileSettledInterPixCharge(charge: InterPixCharge): Promise<boolean> {
  if (charge.status !== 'CONCLUIDA') return false;
  if (charge.settlements.length === 0) {
    throw new Error('Banco Inter marcou a cobrança como concluída sem informar a liquidação.');
  }
  for (const settlement of charge.settlements) {
    await reconcileInterPix({
      eventId: settlement.endToEndId,
      txid: charge.id,
      endToEndId: settlement.endToEndId,
      amountCents: settlement.amountCents,
      receivedAt: settlement.receivedAt,
    });
  }
  return true;
}

function comprovanteAsaas(valor?: string) {
  if (!valor || valor.length > 2048) return null;
  try {
    const url = new URL(valor);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && (url.hostname === 'asaas.com' || url.hostname.endsWith('.asaas.com')) ? url.href : null;
  } catch { return null; }
}

/**
 * A taxa é a diferença entre o bruto e o líquido do Asaas. Como os dois chegam
 * acumulados, só o que ainda não foi registrado vira lançamento, rateado entre
 * as parcelas deste evento. O pagamento e o crédito de 70% continuam no bruto.
 */
async function recordProviderFee(connection: PoolConnection, organizationId: string, paymentId: string,
  allocations: ReadonlyArray<{ amountCents: number; paymentRef: string }>,
  amountCents: number, netCents: number | undefined, receivedAt: string, billingType: string) {
  if (netCents === undefined || netCents < 0 || netCents > amountCents || allocations.length === 0) return;
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(t.valor_centavos), 0) AS total FROM financeiro_taxas t
       JOIN financeiro_pagamentos g ON g.instituicao_id = t.instituicao_id
        AND g.organizacao_ref = t.organizacao_ref AND g.ref_core = t.pagamento_ref
      WHERE t.instituicao_id = ? AND t.organizacao_ref = ? AND g.provedor = 'asaas'
        AND SUBSTRING_INDEX(g.provedor_transacao_ref, ':', 1) = ?`,
    [instituicaoId(), organizationId, paymentId]
  );
  const feeCents = amountCents - netCents - Number(rows[0]?.total ?? 0);
  if (!Number.isSafeInteger(feeCents) || feeCents <= 0) return;
  const allocatedCents = allocations.reduce((total, item) => total + item.amountCents, 0);
  const description = billingType === 'CREDIT_CARD' ? 'Taxa do cartão (Asaas)' : 'Taxa de pagamento (Asaas)';
  let remaining = feeCents;
  for (const [index, allocation] of allocations.entries()) {
    const share = index === allocations.length - 1
      ? remaining : Math.floor(feeCents * allocation.amountCents / allocatedCents);
    remaining -= share;
    if (share <= 0) continue;
    const feeRef = `taxa-${allocation.paymentRef}`;
    await connection.execute(
      `INSERT INTO financeiro_taxas
         (id, instituicao_id, organizacao_ref, ref_core, pagamento_ref, tipo, valor_centavos, incorrida_em, descricao)
       VALUES (?, ?, ?, ?, ?, 'provider', ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = id`,
      [rowId('taxa', feeRef), instituicaoId(), organizationId, feeRef, allocation.paymentRef,
        share, toSqlTimestamp(receivedAt), description]
    );
  }
}

export async function reconcileAsaasPayment(input: {
  eventId: string;
  eventType: string;
  paymentId: string;
  amountCents: number;
  /** Valor líquido acumulado informado pelo Asaas, para registrar a taxa. */
  netCents?: number;
  receivedAt: string;
  billingType: string;
  receiptUrl?: string;
}): Promise<'processed' | 'duplicate' | 'unknown'> {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const chargeRows = await providerCharges(connection, input.paymentId);
    if (chargeRows.length === 0) {
      await connection.rollback();
      return 'unknown';
    }
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id FROM financeiro_webhooks_asaas
        WHERE instituicao_id = ? AND evento_ref = ? LIMIT 1`,
      [instituicaoId(), input.eventId]
    );
    if (existing[0]) {
      await connection.rollback();
      return 'duplicate';
    }
    await connection.execute(
      `INSERT INTO financeiro_webhooks_asaas
         (id, instituicao_id, evento_ref, evento_tipo, provedor_pagamento_ref)
       VALUES (?, ?, ?, ?, ?)`,
      [rowId('asaas_event', input.eventId), instituicaoId(), input.eventId,
        input.eventType, input.paymentId]
    );
    const paymentMethod = input.billingType === 'PIX'
      ? 'pix'
      : input.billingType === 'CREDIT_CARD'
        ? 'card'
        : input.billingType === 'BOLETO' ? 'boleto' : 'other';
    const pacote = chargeRows.find(row => row.pacote_id);
    if (pacote && (pacote.pacote_divergente || chargeRows.length !== 1 || Number(pacote.valor_centavos) !== input.amountCents)) {
      await connection.execute(`INSERT INTO financeiro_pacote_divergencias
        (pacote_id,evento_ref,recebido_centavos,recebido_em) VALUES (?,?,?,?)`,
      [pacote.pacote_id, input.eventId, input.amountCents, toSqlTimestamp(input.receivedAt)]);
      await connection.commit();
      return 'processed';
    }
    const { allocations, fullyPaid } = await allocateSettlement(connection, chargeRows,
      input.amountCents, 'asaas', input.paymentId);
    const registrados: Array<{ amountCents: number; paymentRef: string }> = [];
    for (const allocation of allocations) {
      const charge = chargeRows.find((row) => String(row.ref_core) === allocation.reference)!;
      await recordBatchDiscount(connection, charge, input.receivedAt);
      const basePaymentRef = `asaas-${input.paymentId}-${charge.ref_core}`;
      const paymentRef = allocation.parcelIndex === 1 ? basePaymentRef : `${basePaymentRef}:${allocation.parcelIndex}`;
      registrados.push({ amountCents: allocation.amountCents, paymentRef });
      const baseTransactionRef = chargeRows.length === 1 ? input.paymentId : `${input.paymentId}:${charge.ref_core}`;
      const transactionRef = allocation.parcelIndex === 1
        ? baseTransactionRef
        : `${baseTransactionRef}:${allocation.parcelIndex}`;
      await connection.execute(
        `INSERT INTO financeiro_pagamentos
           (id, instituicao_id, organizacao_ref, ref_core, cobranca_ref, recebido_em,
            valor_centavos, forma, status, provedor, provedor_transacao_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'asaas', ?)`,
        [rowId('pagamento', paymentRef), instituicaoId(), charge.organizacao_ref, paymentRef,
          charge.ref_core, toSqlTimestamp(input.receivedAt), allocation.amountCents, paymentMethod, transactionRef]
      );
      await connection.execute(
        `UPDATE financeiro_cobrancas SET status = ?, forma_pagamento = ?, atualizado_em = CURRENT_TIMESTAMP(3)
          WHERE instituicao_id = ? AND ref_core = ?`,
        [allocation.fullyPaid ? 'paid' : 'partially_paid', paymentMethod, instituicaoId(), charge.ref_core]
      );
    }
    await recordProviderFee(connection, String(chargeRows[0].organizacao_ref), input.paymentId, registrados,
      input.amountCents, input.netCents, input.receivedAt, input.billingType);
    const receipt = comprovanteAsaas(input.receiptUrl);
    if (receipt) await connection.query(`UPDATE financeiro_pagamentos SET comprovante_url=?
      WHERE instituicao_id=? AND organizacao_ref=? AND provedor='asaas' AND cobranca_ref IN (?)
        AND SUBSTRING_INDEX(provedor_transacao_ref,':',1)=? AND comprovante_url IS NULL`,
    [receipt,instituicaoId(),chargeRows[0].organizacao_ref,chargeRows.map(c => c.ref_core),input.paymentId]);
    await connection.execute(
      `UPDATE financeiro_checkouts_asaas SET status = ?
        WHERE instituicao_id = ? AND provedor_pagamento_ref = ?`,
      [fullyPaid ? 'paid' : 'pending', instituicaoId(), input.paymentId]
    );
    await connection.commit();
    return 'processed';
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
