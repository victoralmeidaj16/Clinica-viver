import 'server-only';

import type { RequestContext } from './context';
import { ApplicationError } from './http';
import type { VencimentoAgendamento } from '@/server/scheduling/gestaoAgendaRepository';
import { parseAgendaBlockInput } from '@/server/scheduling/agendaBlockInput';
import {
  cancelAppointment,
  completeAppointment,
  createBlock,
  deleteBlock,
  getContatosDaSessao,
  getProfessionalAgendaProfile,
  listAppointments,
  listAvailability,
  listBlocks,
  replaceAvailability,
  rescheduleAppointmentProfessional,
  updateAppointmentDetails,
  type JanelaEditavel,
  type ResultadoConfirmacaoRealizacao,
  type UpdateAppointmentInput,
  type UpdateAppointmentOptions,
} from '@/server/scheduling/agendaRepository';
import { avisarSessaoCancelada } from '@/server/scheduling/agendaAvisos';
import { getCaptureRepository } from '@/server/persistence/captureRepository';
import { regrasDuracaoSessao } from '@/lib/duracaoSessao';
import { regrasDuracaoDoProfissional } from '@/server/scheduling/regrasDuracaoProfissional';
import { atualizarVencimentoCobrancaSessao, cancelarCobrancaDaSessao, garantirCobrancaDaSessao } from '@/server/payments/sessionCharge';

/**
 * A agenda pelo lado de quem atende.
 *
 * Toda função aqui começa resolvendo o perfil profissional da sessão e passa
 * esse par (organização, profissional) adiante. Nenhuma rota aceita o id do
 * profissional vindo do corpo: a agenda que o psicólogo edita é sempre a dele,
 * e deixar isso a cargo do cliente transformaria a aba em um editor da agenda
 * alheia.
 */

function perfilDaSessao(context: RequestContext): { organizationId: string; professionalId: string } {
  const professionalId = context.actor.professionalProfileId;
  if (!professionalId) {
    throw new ApplicationError(
      'FORBIDDEN',
      'A agenda está disponível apenas para perfis profissionais.',
      403
    );
  }
  return { organizationId: context.actor.organizationId, professionalId };
}

export async function getAgendaOverview(context: RequestContext) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  const profile = await getProfessionalAgendaProfile(organizationId, professionalId);
  if (!profile) throw new ApplicationError('NOT_FOUND', 'Perfil profissional ativo não encontrado.', 404);

  // Sessões antigas ainda não confirmadas continuam visíveis pelo repositório;
  // as já encerradas permanecem por 90 dias para conferência e pagamento.
  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  const [availability, blocks, appointments, captacao] = await Promise.all([
    listAvailability(organizationId, professionalId),
    listBlocks(organizationId, professionalId),
    listAppointments(organizationId, professionalId, desde),
    getCaptureRepository().read(),
  ]);
  const cadastro = captacao.cadastrosPsicologos.find((psi) => psi.profissionalRef === professionalId);

  return {
    professionalName: profile.professionalName,
    servicosHabilitados: profile.servicosHabilitados,
    ...(() => {
      const regras = regrasDuracaoSessao({ ...cadastro, servicosHabilitados: profile.servicosHabilitados });
      return { duracoesFixas: regras.duracoesFixas, permiteDuracaoVariavel: regras.permiteVariavel };
    })(),
    agendaToken: profile.token,
    availability,
    blocks,
    appointments,
  };
}

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Valida a grade inteira antes de gravar: meia grade salva é pior que nenhuma. */
export function parseAvailability(body: Record<string, unknown>): JanelaEditavel[] {
  const bruto = Array.isArray(body.availability) ? body.availability : null;
  if (!bruto) throw new ApplicationError('INVALID_INPUT', 'Envie a grade de horários.', 400);

  const janelas = bruto.map((item) => {
    const janela = item as Record<string, unknown>;
    const diaSemana = Number(janela.diaSemana);
    const horaInicio = String(janela.horaInicio ?? '');
    const horaFim = String(janela.horaFim ?? '');
    const duracaoMin = Number(janela.duracaoMin ?? 50);
    const intervaloMin = Number(janela.intervaloMin ?? 0);

    if (!Number.isInteger(diaSemana) || diaSemana < 0 || diaSemana > 6) {
      throw new ApplicationError('INVALID_INPUT', 'Dia da semana inválido.', 400);
    }
    if (!HORA.test(horaInicio) || !HORA.test(horaFim)) {
      throw new ApplicationError('INVALID_INPUT', 'Use horários no formato HH:MM.', 400);
    }
    if (horaFim <= horaInicio) {
      throw new ApplicationError(
        'INVALID_INPUT',
        `A janela de ${horaInicio} às ${horaFim} termina antes de começar.`,
        400
      );
    }
    if (!Number.isInteger(duracaoMin) || duracaoMin < 15 || duracaoMin > 240) {
      throw new ApplicationError('INVALID_INPUT', 'A duração deve ficar entre 15 e 240 minutos.', 400);
    }
    if (!Number.isInteger(intervaloMin) || intervaloMin < 0 || intervaloMin > 60) {
      throw new ApplicationError('INVALID_INPUT', 'O intervalo entre sessões deve ficar entre 0 e 60 minutos.', 400);
    }
    return {
      diaSemana,
      horaInicio,
      horaFim,
      duracaoMin,
      intervaloMin,
      modalidade: janela.modalidade === 'online' ? 'online' : 'presencial',
    } as JanelaEditavel;
  });

  // Duas janelas sobrepostas no mesmo dia gerariam horários repetidos na tela
  // do paciente, e o banco só reclamaria se o início coincidisse exatamente.
  for (const [indice, janela] of janelas.entries()) {
    const conflito = janelas.slice(indice + 1).find(
      (outra) =>
        outra.diaSemana === janela.diaSemana &&
        outra.horaInicio < janela.horaFim &&
        outra.horaFim > janela.horaInicio
    );
    if (conflito) {
      throw new ApplicationError(
        'INVALID_INPUT',
        `As janelas de ${janela.horaInicio} e ${conflito.horaInicio} se sobrepõem no mesmo dia.`,
        400
      );
    }
  }

  return janelas;
}

export async function saveAvailability(context: RequestContext, janelas: readonly JanelaEditavel[]) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  const [captacao, profile] = await Promise.all([
    getCaptureRepository().read(),
    getProfessionalAgendaProfile(organizationId, professionalId),
  ]);
  const cadastro = captacao.cadastrosPsicologos.find((psi) => psi.profissionalRef === professionalId);
  const regras = regrasDuracaoSessao({ ...cadastro, servicosHabilitados: profile?.servicosHabilitados });
  const temDuracaoInvalida = janelas.some((janela) =>
    !regras.duracoesFixas.includes(janela.duracaoMin)
    && !(regras.permiteVariavel && janela.duracaoMin >= 15 && janela.duracaoMin <= 240)
  );
  if (temDuracaoInvalida) {
    throw new ApplicationError('INVALID_INPUT', 'A duração escolhida não está disponível para o seu tipo de atendimento.', 400);
  }
  await replaceAvailability(organizationId, professionalId, janelas);
  return { availability: await listAvailability(organizationId, professionalId) };
}

/**
 * Bloqueio informado em datas locais e gravado em instantes absolutos.
 *
 * O profissional pensa "de 20 a 27 de setembro", não em UTC. O dia final entra
 * inteiro — bloquear até o dia 27 e ainda receber marcação às 15h do dia 27
 * seria exatamente o contrário do pedido.
 */
export async function addBlock(context: RequestContext, body: Record<string, unknown>) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  const parsed = parseAgendaBlockInput(body);
  if (!parsed.ok) throw new ApplicationError('INVALID_INPUT', parsed.mensagem, 400);

  const resultado = await createBlock(organizationId, professionalId, parsed.intervalo);
  if (resultado === 'appointment_conflict') {
    throw new ApplicationError(
      'APPOINTMENT_CONFLICT',
      'Já existe uma sessão da clínica nesse período. Cancele ou reagende a sessão antes de bloquear.',
      409
    );
  }
  if (resultado === 'block_conflict') {
    throw new ApplicationError('BLOCK_CONFLICT', 'Esse período já possui um bloqueio.', 409);
  }
  return { blocks: await listBlocks(organizationId, professionalId) };
}

export async function removeBlock(context: RequestContext, blockId: string) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  await deleteBlock(organizationId, professionalId, blockId);
  return { blocks: await listBlocks(organizationId, professionalId) };
}

export async function cancelAgendaAppointment(
  context: RequestContext,
  appointmentId: string,
  motivo: string
) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  if (!motivo.trim()) {
    throw new ApplicationError('INVALID_INPUT', 'O motivo do cancelamento é obrigatório.', 400);
  }
  // Os contatos são lidos antes do UPDATE porque a mensagem fala do horário
  // que deixou de valer, e depois do cancelamento a linha continua lá mas o
  // aviso já não teria de onde tirar "sua sessão de quinta às 14h".
  const sessao = await getContatosDaSessao(appointmentId);
  const cancelado = await cancelAppointment(
    organizationId,
    professionalId,
    appointmentId,
    motivo.trim()
  );
  if (cancelado === 'status_locked') {
    throw new ApplicationError('INVALID_APPOINTMENT_STATUS', 'O estado deste atendimento não permite cancelamento comum.', 409);
  }
  if (cancelado === 'completed_locked') {
    throw new ApplicationError(
      'APPOINTMENT_ALREADY_COMPLETED',
      'Este atendimento já foi realizado ou possui registro de sessão clínica e não pode ser cancelado.',
      409
    );
  }
  if (!cancelado) {
    throw new ApplicationError('NOT_FOUND', 'Agendamento não encontrado ou já cancelado.', 404);
  }
  if (await cancelarCobrancaDaSessao(appointmentId) === 'failed') {
    throw new ApplicationError('CHARGE_CANCELLATION_FAILED', 'A sessão foi cancelada, mas a cobrança ainda não. Tente cancelar novamente para concluir.', 502);
  }
  if (sessao) await avisarSessaoCancelada(sessao);

  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  return { appointments: await listAppointments(organizationId, professionalId, desde) };
}

/** Traduz o resultado da conclusão em erro de aplicação; `already_completed` fica a cargo do chamador. */
function exigirConclusao(resultado: ResultadoConfirmacaoRealizacao) {
  if (resultado === 'not_found') {
    throw new ApplicationError('NOT_FOUND', 'Agendamento não encontrado.', 404);
  }
  if (resultado === 'too_early') {
    throw new ApplicationError(
      'APPOINTMENT_NOT_FINISHED',
      'A realização só pode ser confirmada depois do horário previsto para o término.',
      409
    );
  }
  if (resultado === 'invalid_status') {
    throw new ApplicationError(
      'INVALID_APPOINTMENT_STATUS',
      'Somente uma sessão agendada ou confirmada pode ser marcada como realizada.',
      409
    );
  }
}

const PRAZO_COBRANCA_POS_SESSAO_MS = 3 * 24 * 60 * 60_000;

/**
 * Garante a cobrança individual da sessão que acabou de ser confirmada.
 *
 * Sob cota personalizada, quem paga só se decide na confirmação de realização:
 * a sessão pode ter sido agendada quando a cota ainda comportava mais uma e
 * chegar aqui já esgotada, sem cobrança nenhuma emitida. Fora da transação,
 * porque `garantirCobrancaDaSessao` trava o mesmo agendamento — e sem drama se
 * falhar: a cobrança é idempotente e o financeiro nunca desfaz agenda.
 */
async function cobrarPacienteSePreciso(appointmentId: string) {
  // A sessão já aconteceu, então o vencimento não pode ser o horário dela: a
  // cobrança nasceria vencida e seria recusada. Três dias corridos a partir da
  // confirmação é a mesma folga do boleto, contada de quando o paciente ficou
  // sabendo que aquela sessão era por conta dele.
  const vencimento = new Date(Date.now() + PRAZO_COBRANCA_POS_SESSAO_MS).toISOString();
  try { await garantirCobrancaDaSessao(appointmentId, vencimento); }
  catch (cause) {
    console.error(`[agenda] Falha ao emitir a cobrança da sessão ${appointmentId}.`, cause);
  }
}

export async function confirmAgendaAppointmentCompleted(
  context: RequestContext,
  appointmentId: string
) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  const resultado = await completeAppointment(organizationId, professionalId, appointmentId);
  exigirConclusao(resultado);
  if (resultado === 'already_completed') {
    throw new ApplicationError(
      'INVALID_APPOINTMENT_STATUS',
      'Este atendimento já está marcado como realizado.',
      409
    );
  }
  await cobrarPacienteSePreciso(appointmentId);

  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  return { appointments: await listAppointments(organizationId, professionalId, desde) };
}

export async function updateAgendaAppointmentChargeDue(
  context: RequestContext,
  appointmentId: string,
  dueAt: string,
  aposAlteracao?: (anterior: VencimentoAgendamento) => Promise<void>
) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  const outcome = await atualizarVencimentoCobrancaSessao({ organizationId, professionalId, appointmentId, dueAt, aposAlteracao, autor:{ usuarioRef:context.actor.userId } });
  if (outcome === 'not_found') throw new ApplicationError('NOT_FOUND', 'Cobrança da sessão não encontrada.', 404);
  if (outcome === 'rejected') throw new ApplicationError('BANK_DUE_REJECTED', 'A instituição não confirmou o saldo e o prazo solicitados.', 409);
  if (outcome === 'paid') throw new ApplicationError('CHARGE_SETTLED', 'O vencimento não pode ser alterado após o pagamento.', 409);
  if (outcome === 'invalid') throw new ApplicationError('INVALID_INPUT', 'O vencimento deve estar no futuro.', 400);
  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  return { pending:outcome === 'queued', appointments: await listAppointments(organizationId, professionalId, desde) };
}

export async function rescheduleAgendaAppointment(
  context: RequestContext,
  appointmentId: string,
  startsAt: string,
  endsAt: string,
  expectedVersion?: number
) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  if (!startsAt || !endsAt) {
    throw new ApplicationError('INVALID_INPUT', 'Envie o início e o fim da sessão.', 400);
  }
  const startsAtDate = new Date(startsAt);
  const end = Date.parse(endsAt);
  if (!Number.isFinite(startsAtDate.getTime()) || !Number.isFinite(end) || end <= startsAtDate.getTime()) {
    throw new ApplicationError('INVALID_INPUT', 'Informe datas válidas e término posterior ao início.', 400);
  }
  if (startsAtDate.getTime() <= Date.now()) {
    throw new ApplicationError('INVALID_INPUT', 'O novo horário deve estar no futuro.', 400);
  }

  const outcome = await rescheduleAppointmentProfessional(
    organizationId,
    professionalId,
    appointmentId,
    startsAt,
    endsAt,
    { expectedVersion }
  );

  if (outcome === 'stale') {
    throw new ApplicationError('APPOINTMENT_CHANGED', 'A sessão foi alterada enquanto você remarcava. Atualize a agenda e escolha o horário de novo.', 409);
  }
  if (outcome === 'invalid') throw new ApplicationError('INVALID_INPUT', 'O término deve ser posterior ao início.', 400);
  if (outcome === 'duration_locked') throw new ApplicationError('FORBIDDEN', 'Reagendar mantém a duração atual da sessão.', 403);
  if (outcome === 'not_found') {
    throw new ApplicationError('NOT_FOUND', 'Agendamento não encontrado.', 404);
  }
  if (outcome === 'conflict') {
    throw new ApplicationError('SLOT_CONFLICT', 'Este horário já possui outro agendamento ou bloqueio.', 409);
  }

  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  return { appointments: await listAppointments(organizationId, professionalId, desde) };
}

export async function editAgendaAppointment(
  context: RequestContext,
  appointmentId: string,
  input: UpdateAppointmentInput,
  opcoes: Pick<UpdateAppointmentOptions, 'somenteAgendadas' | 'permitirHorarioPassado' | 'permitirCorrecaoAdministrativa' | 'registrarAlteracaoGestao'> = {}
) {
  const { organizationId, professionalId } = perfilDaSessao(context);
  if ((input.custeadoPelaEmpresa !== undefined || input.valorCentavos !== undefined)
    && !context.actor.roles?.some((role) => role === 'owner' || role === 'admin')) {
    throw new ApplicationError(
      'FORBIDDEN',
      'A alteração de valor ou responsável pelo pagamento é exclusiva do perfil administrador.',
      403
    );
  }
  if (input.valorCentavos !== undefined
    && (!Number.isSafeInteger(input.valorCentavos) || input.valorCentavos <= 0 || input.valorCentavos > 10_000_000)) {
    throw new ApplicationError('INVALID_INPUT', 'Informe um valor de sessão válido em reais.', 400);
  }
  if (input.startsAt) {
    const startsAtDate = new Date(input.startsAt);
    if (isNaN(startsAtDate.getTime())) {
      throw new ApplicationError('INVALID_INPUT', 'Data de início inválida.', 400);
    }
  }

  // Marcar como realizado não é uma edição de campo: passa pelo fluxo de
  // conclusão, que valida o término e materializa a sessão clínica e a
  // cobrança empresarial. Aqui a edição cuida só de horário e modalidade.
  const querRealizar = input.status === 'realizado';
  const duracaoVariavelPermitida = input.startsAt && input.endsAt
    ? (await regrasDuracaoDoProfissional(professionalId,
      (await getProfessionalAgendaProfile(organizationId, professionalId))?.servicosHabilitados)).permiteVariavel
    : undefined;
  const outcome = await updateAppointmentDetails(
    organizationId,
    professionalId,
    appointmentId,
    querRealizar ? { ...input, status: undefined } : input,
    { concluirDepois: querRealizar,
      podeAlterarDuracao: context.actor.roles.some((role) => role === 'professional' || role === 'admin' || role === 'owner'),
      duracaoVariavelPermitida,
      ...opcoes }
  );

  if (outcome === 'not_found') {
    throw new ApplicationError('NOT_FOUND', 'Agendamento não encontrado.', 404);
  }
  if (outcome === 'stale') {
    throw new ApplicationError('APPOINTMENT_CHANGED', 'A sessão foi alterada enquanto você editava. Atualize a agenda e revise os dados.', 409);
  }
  if (outcome === 'conflict') {
    throw new ApplicationError('SLOT_CONFLICT', 'Este horário já possui outro agendamento ou bloqueio.', 409);
  }
  if (outcome === 'past_start') {
    throw new ApplicationError('INVALID_INPUT', 'O novo horário deve estar no futuro.', 400);
  }
  if (outcome === 'duration_locked') {
    throw new ApplicationError('FORBIDDEN', 'A duração só pode ser alterada em Avaliação Psicológica.', 403);
  }
  if (outcome === 'variable_duration_not_allowed') {
    throw new ApplicationError('INVALID_INPUT', 'A pós-graduação do profissional não autoriza duração variável: use 50 minutos ou 1h30.', 400);
  }
  if (outcome === 'invalid_duration') {
    throw new ApplicationError('INVALID_INPUT', 'A duração deve ficar entre 15 e 240 minutos.', 400);
  }
  if (outcome === 'completed_locked') {
    throw new ApplicationError(
      'APPOINTMENT_ALREADY_COMPLETED',
      'Este atendimento já foi confirmado como realizado e gerou registro de sessão, por isso não pode mais ser alterado.',
      409
    );
  }
  if (outcome === 'funding_locked') {
    throw new ApplicationError(
      'APPOINTMENT_FUNDING_LOCKED',
      'O responsável pelo pagamento não pode ser alterado porque esta cobrança já foi paga, faturada ou teve o pagamento iniciado.',
      409
    );
  }
  if (outcome === 'amount_locked') {
    throw new ApplicationError(
      'APPOINTMENT_AMOUNT_LOCKED',
      'O valor da sessão não pode ser alterado porque esta cobrança já foi paga, faturada ou teve o pagamento iniciado.',
      409
    );
  }
  if (outcome === 'funding_quota_exceeded') {
    throw new ApplicationError('APPOINTMENT_FUNDING_QUOTA_EXCEEDED',
      'Esta sessão não cabe na cota da empresa para a data escolhida. Confira o vínculo e o saldo do convênio.', 409);
  }
  if (outcome === 'requires_completion') {
    throw new ApplicationError(
      'INVALID_APPOINTMENT_STATUS',
      'A realização precisa ser confirmada pelo fluxo de conclusão do atendimento.',
      409
    );
  }
  // Recusas da conclusão chegam aqui antes de qualquer gravação: a edição foi
  // desfeita junto com a validação, então nada de horário ou modalidade ficou
  // salvo por trás da mensagem de erro.
  if (outcome === 'not_finished') {
    throw new ApplicationError(
      'APPOINTMENT_NOT_FINISHED',
      'A realização só pode ser confirmada depois do horário previsto para o término.',
      409
    );
  }
  if (outcome === 'cancelled_locked') {
    throw new ApplicationError(
      'APPOINTMENT_CANCELLED',
      'Esta sessão já foi cancelada e não pode ser editada. Agende uma nova sessão, se for o caso.',
      409
    );
  }
  if (outcome === 'no_show_locked') {
    throw new ApplicationError(
      'APPOINTMENT_NO_SHOW',
      'Esta sessão tem falta registrada e não pode ser editada. Agende uma nova sessão, se for o caso.',
      409
    );
  }
  if (outcome === 'invalid_status') {
    throw new ApplicationError(
      'INVALID_APPOINTMENT_STATUS',
      'Somente uma sessão agendada ou confirmada pode ser marcada como realizada.',
      409
    );
  }

  if (outcome === 'completed') {
    await cobrarPacienteSePreciso(appointmentId);
  } else if (querRealizar && !opcoes.registrarAlteracaoGestao) {
    const resultado = await completeAppointment(organizationId, professionalId, appointmentId);
    exigirConclusao(resultado);
    // `already_completed` aqui é apenas o formulário reenviando o status atual.
    if (resultado === 'completed') await cobrarPacienteSePreciso(appointmentId);
  }

  if (input.custeadoPelaEmpresa === false) {
    const inicio = input.startsAt ? Date.parse(input.startsAt) : Number.NaN;
    const dueAt = Number.isFinite(inicio) && inicio > Date.now()
      ? new Date(inicio).toISOString()
      : new Date(Date.now() + PRAZO_COBRANCA_POS_SESSAO_MS).toISOString();
    const charge = await garantirCobrancaDaSessao(appointmentId, dueAt);
    if (charge === 'failed') {
      throw new ApplicationError(
        'SESSION_CHARGE_FAILED',
        'A sessão foi alterada para pagamento da paciente, mas a cobrança não pôde ser criada. Tente novamente.',
        500
      );
    }
  }

  const desde = new Date(Date.now() - 90 * 24 * 60 * 60_000);
  return { appointments: await listAppointments(organizationId, professionalId, desde) };
}
