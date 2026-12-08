import { validatePatientAccessibility } from '@/lib/patientAccessibility';
import { savePatientAccessibility } from '@/server/persistence/mysql/patientAccessibility';
import { assertStaffAuthorized, cancelAppointmentCommand, confirmAppointmentCommand, enqueueNotification, rescheduleAppointmentCommand, scheduleAppointmentCommand, type ScheduleAppointmentInput } from '@thats-life/core';
import type { RequestContext } from './context';
import { ApplicationError } from './http';
import { getApplicationStore, persistApplicationState } from './store';
import {
  cancelarCobrancaDaSessao,
  garantirCobrancaDaSessao,
} from '@/server/payments/sessionCharge';
import { isFutureChargeDueAt } from '@/lib/chargeDue';
import { duracaoCompativelComPublico, publicoColetivo, publicoDaSessao } from '@/lib/publicoDuracaoSessao';
import { profissionalAtendePublico, publicoDoVinculo } from '@/server/scheduling/publicoDoVinculo';
import { canonicalServiceKey, validServiceDuration } from '@/lib/manualAppointment';
import { duracaoDeAvaliacaoPermitida } from '@/lib/duracaoSessao';
import { regrasDuracaoDoProfissional } from '@/server/scheduling/regrasDuracaoProfissional';
import { getContatosDaSessao, getProfessionalAgendaProfile } from '@/server/scheduling/agendaRepository';
import { avisarPacienteSessaoMarcada } from '@/server/scheduling/agendaAvisos';
import { isMysqlConfigured } from '@/server/oci/runtime';
import { rowId } from '@/server/persistence/mysql/mappers';
import { processAppointmentChargeDue } from '@/server/payments/sessionChargeDueWorker';

export async function listAppointments(context: RequestContext) {
  assertStaffAuthorized(context.actor, 'schedule.read', { organizationId: context.actor.organizationId });
  const clinicalOnly = context.actor.roles.includes('professional') &&
    !context.actor.roles.some((role) => role === 'owner' || role === 'admin' || role === 'clinical_director');
  return getApplicationStore().appointments.list({
    organizationId: context.actor.organizationId,
    ...(clinicalOnly && context.actor.professionalProfileId
      ? { professionalId: context.actor.professionalProfileId }
      : {}),
  });
}

export async function createAppointmentFlow(context: RequestContext, input: ScheduleAppointmentInput, chargeDueAt?: string, serviceKey?: string, accessibilityInput?: unknown) {
  const accessibility = validatePatientAccessibility(accessibilityInput);
  if (!accessibility.ok) throw new ApplicationError('INVALID_INPUT', accessibility.error, 400);
  if (!serviceKey?.trim()) {
    throw new ApplicationError('INVALID_INPUT', 'Informe o serviço do agendamento.', 400);
  }
  const store = getApplicationStore();
  let professionalId = input.professionalId?.trim();
  if (!professionalId) {
    const patient = await store.identities.getPatient(context.actor.organizationId, input.patientId);
    if (patient?.primaryProfessionalId) {
      professionalId = patient.primaryProfessionalId;
    } else if (patient?.assignedProfessionalIds?.length) {
      professionalId = patient.assignedProfessionalIds[0];
    }
  }
  if (!professionalId) {
    throw new ApplicationError('INVALID_INPUT', 'O paciente selecionado não possui um psicólogo atribuído.', 400);
  }

  const resolvedInput: ScheduleAppointmentInput = {
    ...input,
    professionalId,
    serviceKey: serviceKey.trim(),
  };

  const isManagement = context.actor.roles.some((role) => role === 'owner' || role === 'admin' || role === 'clinical_director');
  if (!isManagement && context.actor.roles.includes('professional') && context.actor.professionalProfileId !== resolvedInput.professionalId) {
    throw new ApplicationError('FORBIDDEN', 'Um psicólogo só pode agendar para o próprio perfil.', 403);
  }
  const profile = await getProfessionalAgendaProfile(context.actor.organizationId, resolvedInput.professionalId);
  if (!profile) throw new ApplicationError('NOT_FOUND', 'Perfil profissional ativo não encontrado.', 404);
  if (!isManagement && !profile.servicosHabilitados.includes(serviceKey.trim())) {
    throw new ApplicationError('FORBIDDEN', 'Este serviço não está habilitado para o perfil profissional.', 403);
  }
  const durationMinutes = (Date.parse(resolvedInput.endsAt) - Date.parse(resolvedInput.startsAt)) / 60_000;
  if (!validServiceDuration(serviceKey.trim(), durationMinutes)) {
    throw new ApplicationError('INVALID_INPUT', 'A duração informada não é permitida para este serviço.', 400);
  }
  if (canonicalServiceKey(serviceKey.trim()) === 'AVALIACAO' && durationMinutes !== 50 && durationMinutes !== 90
    && !duracaoDeAvaliacaoPermitida(durationMinutes, await regrasDuracaoDoProfissional(resolvedInput.professionalId, profile.servicosHabilitados))) {
    throw new ApplicationError('INVALID_INPUT', 'A pós-graduação do profissional não autoriza duração variável: use 50 minutos ou 1h30.', 400);
  }
  const inicio = Date.parse(resolvedInput.startsAt);
  if (!Number.isFinite(inicio) || inicio <= Date.now()) {
    throw new ApplicationError('INVALID_INPUT', 'O horário da sessão deve estar no futuro.', 400);
  }
  const effectiveDueAt = chargeDueAt || resolvedInput.startsAt;
  if (!isFutureChargeDueAt(effectiveDueAt)) {
    throw new ApplicationError('INVALID_INPUT', 'O vencimento da cobrança deve estar no futuro.', 400);
  }
  const resolveAudience = async () => {
    const publico = await publicoDoVinculo(context.actor.organizationId, input.patientId);
    if (!duracaoCompativelComPublico(serviceKey.trim(), durationMinutes, publico, 'manual')) {
      const duracao = publicoColetivo(publico) ? '1h30' : '50 minutos';
      throw new ApplicationError('INVALID_INPUT', `Pelo público cadastrado (${publico}), este atendimento é de ${duracao}.`, 400);
    }
    const publicoSessao = publicoDaSessao({ serviceKey: serviceKey.trim(), duracaoMin: durationMinutes, publicoDoVinculo: publico });
    if (!await profissionalAtendePublico(context.actor.organizationId, resolvedInput.professionalId, publicoSessao)) {
      throw new ApplicationError('INVALID_INPUT', 'O público do paciente precisa estar entre os públicos atendidos pelo psicólogo. Confira o cadastro com a clínica.', 400);
    }
    return publicoSessao;
  };
  const result = await scheduleAppointmentCommand({ appointments: store.appointments, identities: store.identities, resolveAudience }, context.actor,
    { ...resolvedInput, chargeDueAt: effectiveDueAt },
    { actorUserId: context.actor.userId, occurredAt: resolvedInput.createdAt, correlationId: context.correlationId, commandId: context.idempotencyKey! });
  if (isMysqlConfigured() && accessibility.data !== undefined) {
    await savePatientAccessibility(context.actor.organizationId, input.patientId, accessibility.data);
  }
  const preference = store.preferences.find((item) => item.organizationId === resolvedInput.organizationId && item.patientId === resolvedInput.patientId);
  let reminder: { id?: string; status: string } = { status: 'skipped' };
  // O lembrete externo é complementar. Ausência de preferência ou consentimento
  // não pode transformar um agendamento já persistido em erro para a interface.
  if (preference) {
    try {
      const scheduledFor = new Date(Date.parse(resolvedInput.startsAt) - 60 * 60 * 1000).toISOString();
      const professional = await store.identities.getProfessional(resolvedInput.organizationId, resolvedInput.professionalId);
      const notification = await enqueueNotification({ id: `notification-${result.appointment.id}`, organizationId: resolvedInput.organizationId, patientId: resolvedInput.patientId, recipientReference: `contact-${resolvedInput.patientId}`, channel: 'whatsapp', template: { category: 'appointment_reminder', professionalName: professional?.displayName ?? 'Profissional', appointmentLabel: new Date(resolvedInput.startsAt).toLocaleString('pt-BR', { timeZone: resolvedInput.timezone }) }, preference, consents: store.consents, scheduledFor, idempotencyKey: `${context.idempotencyKey}:reminder`, createdAt: resolvedInput.createdAt }, store.notifications, store.communicationAudit);
      reminder = { id: notification.message.id, status: notification.message.status };
    } catch (error) {
      console.error('[agenda] Agendamento criado sem lembrete externo:', error instanceof Error ? error.message : error);
    }
  }
  await persistApplicationState();
  const dueAt = result.appointment.chargeDueAt ?? effectiveDueAt;
  const chargeStatus = await garantirCobrancaDaSessao(result.appointment.id, dueAt);
  if (isMysqlConfigured()) {
    try {
      const contacts = await getContatosDaSessao(rowId('agendamento', result.appointment.id));
      if (contacts) await avisarPacienteSessaoMarcada(contacts);
    } catch {
      console.error('[agenda] Agendamento salvo, mas não foi possível processar a confirmação ao paciente.');
    }
  }
  return { appointment: result.appointment, reminder, idempotentReplay: result.idempotentReplay,
    charge: { status: chargeStatus, dueAt } };
}

export async function changeAppointment(context: RequestContext, id: string, body: Record<string, unknown>) {
  const store = getApplicationStore(); const metadata = { actorUserId: context.actor.userId, occurredAt: String(body.occurredAt ?? new Date().toISOString()), correlationId: context.correlationId, commandId: context.idempotencyKey! };
  const dependencies = { appointments: store.appointments, identities: store.identities };
  if (body.action === 'reschedule' && !(Date.parse(String(body.startsAt ?? '')) > Date.now())) {
    throw new ApplicationError('INVALID_INPUT', 'O novo horário deve estar no futuro.', 400);
  }
  if (body.action === 'reschedule') {
    const appointment = await store.appointments.getById(context.actor.organizationId, id);
    if (appointment) {
      const requestedDuration = Date.parse(String(body.endsAt ?? '')) - Date.parse(String(body.startsAt ?? ''));
      const currentDuration = Date.parse(appointment.endsAt) - Date.parse(appointment.startsAt);
      if (requestedDuration !== currentDuration && (appointment.serviceKey !== 'AVALIACAO'
        || !context.actor.roles.some((role) => role === 'professional' || role === 'admin' || role === 'owner'))) {
        throw new ApplicationError('FORBIDDEN', 'A duração só pode ser alterada pelo psicólogo ou gestão em Avaliação Psicológica.', 403);
      }
      const minutos = requestedDuration / 60_000;
      if (requestedDuration !== currentDuration && minutos !== 50 && minutos !== 90) {
        const profile = await getProfessionalAgendaProfile(context.actor.organizationId, appointment.professionalId);
        const regras = await regrasDuracaoDoProfissional(appointment.professionalId, profile?.servicosHabilitados);
        if (!duracaoDeAvaliacaoPermitida(minutos, regras)) {
          throw new ApplicationError('INVALID_INPUT', 'A pós-graduação do profissional não autoriza duração variável: use 50 minutos ou 1h30.', 400);
        }
      }
    }
  }
  const cancelled = body.action === 'cancel'
    ? await store.appointments.getById(context.actor.organizationId, id)
    : null;
  if (cancelled?.status === 'cancelled') {
    assertStaffAuthorized(context.actor, 'schedule.write', {
      organizationId: cancelled.organizationId, patientId: cancelled.patientId,
      assignedProfessionalIds: [cancelled.professionalId],
    });
  }
  const result =
    cancelled?.status === 'cancelled'
      ? { appointment: cancelled, idempotentReplay: true }
      : body.action === 'confirm'
      ? await confirmAppointmentCommand(dependencies, context.actor, id, metadata)
      : body.action === 'cancel'
        ? await cancelAppointmentCommand(dependencies, context.actor, id, String(body.reasonCode ?? 'USER_REQUEST'), metadata)
        : body.action === 'reschedule'
          ? await rescheduleAppointmentCommand(dependencies, context.actor, id, String(body.startsAt ?? ''), String(body.endsAt ?? ''), metadata)
          : null;
  if (!result) throw new ApplicationError('INVALID_ACTION', 'Ação de agendamento inválida.', 400);
  await persistApplicationState();
  if (body.action === 'cancel' && await cancelarCobrancaDaSessao(id) === 'failed') {
    throw new ApplicationError('CHARGE_CANCELLATION_FAILED', 'A sessão foi cancelada, mas a cobrança ainda não. Tente cancelar novamente para concluir.', 502);
  }
  if (body.action === 'reschedule' && isMysqlConfigured()) {
    await processAppointmentChargeDue(rowId('agendamento', result.appointment.id));
  }
  return result;
}

export function parseAppointmentInput(body: Record<string, unknown>, context: RequestContext): ScheduleAppointmentInput {
  return { usePatientPackage: body.usarPacote === true, id: String(body.id ?? ''), organizationId: context.actor.organizationId, patientId: String(body.patientId ?? ''), professionalId: String(body.professionalId ?? context.actor.professionalProfileId ?? ''), startsAt: String(body.startsAt ?? ''), endsAt: String(body.endsAt ?? ''), timezone: String(body.timezone ?? 'America/Sao_Paulo'), mode: body.mode === 'in_person' || body.mode === 'phone' ? body.mode : 'video', reminders: [{ id: `${String(body.id ?? '')}-reminder`, channel: 'whatsapp', minutesBefore: 60 }], createdAt: String(body.createdAt ?? new Date().toISOString()) };
}
