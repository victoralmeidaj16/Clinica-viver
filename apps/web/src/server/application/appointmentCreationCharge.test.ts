import { beforeEach, expect, it, vi } from 'vitest';
import { createStaffAccessContext, InMemoryAppointmentRepository, InMemoryIdentityRepository } from '@thats-life/core';
import type { RequestContext } from './context';
vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ publico: vi.fn(), atende: vi.fn(), store: vi.fn(), guarantee: vi.fn(), contacts: vi.fn(), notify: vi.fn(), mysql: false, perfil: vi.fn(), accessibility: vi.fn() }));
vi.mock('@/server/persistence/mysql/patientAccessibility', () => ({ savePatientAccessibility: mocks.accessibility }));
vi.mock('@/server/scheduling/publicoDoVinculo', () => ({ publicoDoVinculo: mocks.publico, profissionalAtendePublico: mocks.atende }));
vi.mock('./store', () => ({ getApplicationStore: mocks.store, persistApplicationState: async () => {} }));
vi.mock('@/server/scheduling/agendaRepository', () => ({ getProfessionalAgendaProfile: mocks.perfil, getContatosDaSessao: mocks.contacts }));
vi.mock('@/server/scheduling/agendaAvisos', () => ({ avisarPacienteSessaoMarcada: mocks.notify }));
vi.mock('@/server/oci/runtime', () => ({ isMysqlConfigured: () => mocks.mysql }));
vi.mock('@/server/payments/sessionCharge', () => ({ garantirCobrancaDaSessao: mocks.guarantee }));
import { createAppointmentFlow } from './appointmentService';
const now = '2026-10-27T12:00:00Z';
const context: RequestContext = { actor: createStaffAccessContext({ id: 'member-test', userId: 'user-test', organizationId: 'org-test',
  roles: ['professional'], status: 'active', professionalProfileId: 'pro-test', createdAt: now, updatedAt: now }),
  correlationId: 'test', idempotencyKey: 'command-test' };
const input = { id: 'appointment-test', organizationId: 'org-test', patientId: 'patient-test', professionalId: 'pro-test',
  startsAt: '2099-01-10T14:00:00Z', endsAt: '2099-01-10T14:50:00Z', timezone: 'America/Sao_Paulo', mode: 'video' as const, reminders: [], createdAt: now };
const dueAt = '2099-01-09T15:00:00Z';
let appointments: InMemoryAppointmentRepository;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.publico.mockReset();
  mocks.atende.mockResolvedValue(true);
  mocks.mysql = false;
  mocks.perfil.mockResolvedValue({ servicosHabilitados: ['PSICOTERAPIA', 'ORIENTACAO_PARENTAL'] });
  appointments = new InMemoryAppointmentRepository();
  const identities = new InMemoryIdentityRepository({ professionals: [{ id: 'pro-test', organizationId: 'org-test',
    userId: 'user-test', displayName: 'Profissional fictício', councilType: 'CRP', councilRegistration: '00/00000',
    status: 'active', createdAt: now, updatedAt: now, specialties: [] }], patients: [{ id: 'patient-test', organizationId: 'org-test',
    displayName: 'Paciente fictício', primaryProfessionalId: 'pro-test', assignedProfessionalIds: ['pro-test'], status: 'active', createdAt: now, updatedAt: now }] });
  mocks.store.mockReturnValue({ appointments, identities, preferences: [] });
});
it('impede novo agendamento pelo profissional quando a clínica retira todos os serviços', async () => {
  mocks.perfil.mockResolvedValue({ servicosHabilitados: [] });
  await expect(createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA')).rejects.toMatchObject({ status: 403 });
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(0);
  expect(mocks.guarantee).not.toHaveBeenCalled();
});

it('confirma ao paciente o agendamento manual mesmo sem preferências de lembrete', async () => {
  mocks.mysql = true;
  const contacts = { agendamentoId: 'physical-id', pacienteTelefone: '11999999999' };
  mocks.contacts.mockResolvedValue(contacts);
  mocks.guarantee.mockResolvedValue('created');
  await createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA');
  expect(mocks.contacts).toHaveBeenCalledWith(expect.any(String));
  expect(mocks.notify).toHaveBeenCalledWith(contacts);
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(1);
});

it('falha no aviso não transforma um agendamento salvo em erro', async () => {
  mocks.mysql = true;
  mocks.contacts.mockRejectedValueOnce(new Error('Contatos indisponíveis'));
  mocks.guarantee.mockResolvedValue('created');
  await expect(createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA')).resolves.toMatchObject({
    appointment: { id: input.id }, charge: { status: 'created' },
  });
});
it('retorna falha parcial da cobrança e preserva o vencimento no agendamento', async () => {
  mocks.guarantee.mockResolvedValue('failed');
  const result = await createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA');
  expect(result).toMatchObject({ charge: { status: 'failed', dueAt } });
  expect(await appointments.getById('org-test', input.id)).toMatchObject({ chargeDueAt: dueAt });
});
it('grava Orientação Parental em família com o serviço original e 90 minutos reservados', async () => {
  mocks.publico.mockResolvedValueOnce('Criança');
  const endsAt = '2099-01-10T15:30:00Z';
  mocks.guarantee.mockResolvedValue('created');
  await createAppointmentFlow(context, { ...input, endsAt }, dueAt, 'ORIENTACAO_PARENTAL');
  const session = await appointments.getById('org-test', input.id);
  expect(session?.audience).toBe('Família');
  expect(session?.serviceKey).toBe('ORIENTACAO_PARENTAL');
  expect(Date.parse(session!.endsAt) - Date.parse(session!.startsAt)).toBe(90 * 60_000);
});
it('retenta a cobrança sem duplicar a sessão nem substituir o vencimento original', async () => {
  mocks.guarantee.mockResolvedValueOnce('failed').mockResolvedValueOnce('created');
  await createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA');
  const replay = await createAppointmentFlow(context, input, '2099-01-08T15:00:00Z', 'PSICOTERAPIA');
  expect(replay).toMatchObject({ idempotentReplay: true, charge: { status: 'created', dueAt } });
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(1);
  expect(mocks.guarantee).toHaveBeenLastCalledWith(input.id, dueAt);
});

it('salva a adaptação no paciente autorizado após criar o agendamento manual', async () => {
  mocks.mysql = true;
  const accessibility = { necessita: true, descricao: 'Acesso sem degraus' };
  await createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA', accessibility);
  expect(mocks.accessibility).toHaveBeenCalledWith('org-test', 'patient-test', accessibility);
});
it('recusa acessibilidade inválida antes de criar sessão ou cobrança', async () => {
  await expect(createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA', { necessita: 'sim' })).rejects.toMatchObject({ status: 400 });
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(0);
  expect(mocks.guarantee).not.toHaveBeenCalled();
  expect(mocks.accessibility).not.toHaveBeenCalled();
});
it('não altera acessibilidade de paciente não vinculado ao psicólogo', async () => {
  mocks.mysql = true;
  await expect(createAppointmentFlow(context, { ...input, patientId: 'patient-other' }, dueAt,
    'PSICOTERAPIA', { necessita: false })).rejects.toBeDefined();
  expect(mocks.publico).not.toHaveBeenCalled();
  expect(mocks.accessibility).not.toHaveBeenCalled();
});

it('recusa 90 minutos em psicoterapia para adulto antes de criar a sessão', async () => {
  mocks.publico.mockResolvedValueOnce('Adulto');
  await expect(createAppointmentFlow(context, { ...input, endsAt: '2099-01-10T15:30:00Z' }, dueAt, 'PSICOTERAPIA'))
    .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Adulto.*50 minutos/) });
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(0);
});
it('impede a sessão e a cobrança quando o público vinculado é incompatível', async () => {
  mocks.publico.mockResolvedValue('Mulher adulta');
  mocks.atende.mockResolvedValue(false);
  await expect(createAppointmentFlow(context, input, dueAt, 'PSICOTERAPIA')).rejects.toMatchObject({ status: 400 });
  expect(mocks.atende).toHaveBeenCalledWith('org-test', 'pro-test', 'Mulher adulta');
  expect(await appointments.list({ organizationId: 'org-test' })).toHaveLength(0);
  expect(mocks.guarantee).not.toHaveBeenCalled();
});
it('grava psicoterapia coletiva de 90 minutos e preserva o público no replay', async () => {
  mocks.publico.mockResolvedValueOnce('Grupo').mockResolvedValueOnce('Adulto');
  const groupInput = { ...input, endsAt: '2099-01-10T15:30:00Z' };
  await createAppointmentFlow(context, groupInput, dueAt, 'PSICOTERAPIA');
  expect(mocks.publico).toHaveBeenCalledWith('org-test', 'patient-test');
  expect(await appointments.getById('org-test', input.id)).toMatchObject({ audience: 'Grupo' });
  await expect(createAppointmentFlow(context, groupInput, dueAt, 'PSICOTERAPIA'))
    .resolves.toMatchObject({ idempotentReplay: true, appointment: { audience: 'Grupo' } });
});
