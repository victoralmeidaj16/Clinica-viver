'use client';

import { PatientAccessibilityFields } from '../patients/PatientAccessibilityFields';
import type { PatientAccessibility } from '@/lib/patientAccessibility';
import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Clock3,
  UserRound,
} from 'lucide-react';
import { useManualAppointmentSubmission } from './useManualAppointmentSubmission';
import { AppointmentFrequencyField } from './AppointmentFrequencyField';
import { variableDurationMinutes } from './VariableDurationFields';
import { ManualAppointmentServiceFields } from './ManualAppointmentServiceFields';
import { ManualAppointmentHeader } from './ManualAppointmentHeader';
import { ManualAppointmentActions } from './ManualAppointmentActions';
import { ManualAppointmentModeFields } from './ManualAppointmentModeFields';
import { ManualAppointmentChargeDue } from './ManualAppointmentChargeDue';
import type { CusteioAoAgendar } from '@/lib/sessionChargeRules';
import {
  CLINICAL_SERVICES,
  validServiceDuration,
  monthlyRecurrenceDates,
  todayAtClinic,
  type AppointmentFrequency,
  type ManualAppointmentMode,
} from '@/lib/manualAppointment';

export interface ManualAppointmentPatient {
  acessibilidade?: PatientAccessibility | null;
  id: string;
  displayName: string;
  status: string;
  primaryProfessionalId?: string;
  professionalName?: string;
  convenioNome?: string;
  custeioAoAgendar?: CusteioAoAgendar;
}

interface Props {
  patients: readonly ManualAppointmentPatient[];
  servicosHabilitados?: readonly string[];
  permiteDuracaoVariavel?: boolean;
  initialPatientId?: string;
  adminMode?: boolean;
  onClose: () => void;
  onScheduled?: () => void | Promise<void>;
}

type DurationPreset = 50 | 90 | 'manual';

export function ManualAppointmentDialog({
  patients,
  servicosHabilitados,
  permiteDuracaoVariavel,
  initialPatientId,
  adminMode = false,
  onClose,
  onScheduled,
}: Props) {
  const eligible = useMemo(
    () =>
      patients
        .filter((patient) => patient.status !== 'discharged' && patient.status !== 'paused')
        .sort((a, b) => a.displayName.localeCompare(b.displayName, 'pt-BR')),
    [patients]
  );

  const [accessibilityByPatient, setAccessibilityByPatient] = useState<Record<string, PatientAccessibility | null>>({});
  const initialPatient = eligible.find((patient) => patient.id === initialPatientId);
  const [patientId, setPatientId] = useState(initialPatient?.id ?? '');
  const selectedPatient = useMemo(
    () => eligible.find((p) => p.id === patientId),
    [eligible, patientId]
  );
  const servicosDisponiveis = useMemo(
    () => !servicosHabilitados || (adminMode && !servicosHabilitados.length)
      ? CLINICAL_SERVICES
      : CLINICAL_SERVICES.filter((servico) => servicosHabilitados.includes(servico.key)),
    [adminMode, servicosHabilitados]
  );
  const [escolha, setServiceKey] = useState('');
  const selectedService = servicosDisponiveis.find((s) => s.key === escolha) ?? servicosDisponiveis[0];
  const serviceKey = selectedService?.key ?? '';
  const [durationPreset, setDurationPreset] = useState<DurationPreset>(50);
  const [customHours, setCustomHours] = useState('');
  const [customMinutes, setCustomMinutes] = useState('');
  const [date, setDate] = useState(() => todayAtClinic());
  const [time, setTime] = useState('14:00');
  const [frequency, setFrequency] = useState<AppointmentFrequency>('weekly');
  const [customDates, setCustomDates] = useState<string[]>([]);
  const [mode, setMode] = useState<ManualAppointmentMode>('video');
  const [chargeDueDate, setChargeDueDate] = useState(() => todayAtClinic());
  const [chargeDueTime, setChargeDueTime] = useState('14:00');
  const [customDue, setCustomDue] = useState(false);
  const [usarPacote, setUsarPacote] = useState(false);
  const custeio = selectedPatient?.custeioAoAgendar;

  const variableDuration = Boolean(selectedService?.variableDuration);
  const manualDuration = variableDuration && durationPreset === 'manual';
  let durationMinutes = selectedService?.durationMinutes ?? 0;
  if (manualDuration) durationMinutes = variableDurationMinutes(customHours, customMinutes);
  else if ((variableDuration || selectedService?.durationOptions) && durationPreset !== 'manual') durationMinutes = durationPreset;
  const validDuration = validServiceDuration(serviceKey, durationMinutes);
  const recurrenceDates = useMemo(() => frequency === 'custom' ? customDates : monthlyRecurrenceDates(date, frequency), [date, frequency, customDates]);

  const { submit, saving, message, completed } = useManualAppointmentSubmission({
    patientId, usarPacote, professionalId: selectedPatient?.primaryProfessionalId, adminMode, recurrenceDates, date, time,
    acessibilidade: accessibilityByPatient[patientId],
    durationMinutes, validDuration, chargeDueDate, chargeDueTime, companyFunded: custeio === 'empresa', mode, serviceKey, onScheduled,
  });

  if (!selectedService) return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/60 p-4" role="dialog" aria-label="Agendamento">
      <div className="rounded-2xl bg-surface p-6">
        <p>Nenhum serviço autorizado pela clínica para agendamento.</p>
        <button type="button" className="mt-4 font-bold text-psi-deep" onClick={onClose}>Fechar</button>
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/70 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <section role="dialog" aria-modal="true" aria-labelledby="manual-appointment-title" className="flex max-h-[calc(100dvh-1rem)] w-full max-w-xl flex-col overflow-hidden rounded-t-[2rem] border border-white/10 bg-white shadow-2xl sm:max-h-[calc(100dvh-2rem)] sm:rounded-[2rem]">
        <ManualAppointmentHeader onClose={onClose} />

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:px-6">
          {message && (
            <div role="status" className={`flex items-center gap-2 rounded-2xl border px-4 py-3 text-xs font-bold ${message.kind === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : message.kind === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
              {message.kind === 'success' ? <CheckCircle2 className="h-4 w-4" /> : <Clock3 className="h-4 w-4" />}
              {message.text}
            </div>
          )}

          <label className="block text-xs font-bold text-ink">
            Paciente *
            <span className="relative mt-1.5 block">
              <UserRound className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-muted" />
              <select
                required
                value={patientId}
                onChange={(event) => setPatientId(event.target.value)}
                disabled={Boolean(initialPatient) || saving || completed}
                className="input w-full appearance-none py-3 pl-10 pr-10 text-xs font-bold"
              >
                <option value="">Selecione um paciente</option>
                {eligible.map((patient) => (
                  <option
                    key={patient.id}
                    value={patient.id}
                    disabled={adminMode && !patient.primaryProfessionalId}
                  >
                    {patient.displayName}
                    {patient.professionalName
                      ? ` — Psicólogo: ${patient.professionalName}`
                      : adminMode
                        ? ' — (Sem psicólogo atribuído)'
                        : ''}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-3.5 top-3.5 h-4 w-4 text-muted" />
            </span>
          </label>

          {selectedPatient?.professionalName && (
            <div className="flex items-center gap-2 rounded-xl border border-psi-soft bg-psi-light/60 px-3.5 py-2.5 text-xs font-semibold text-psi-deep">
              <UserRound className="h-4 w-4 shrink-0 text-psi-vibrant" />
              <span>Psicólogo atribuído: <strong>{selectedPatient.professionalName}</strong></span>
            </div>
          )}

          {adminMode && selectedPatient && !selectedPatient.primaryProfessionalId && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-bold text-rose-800">
              Este paciente ainda não possui um psicólogo atribuído. Atribua um psicólogo no cadastro do paciente antes de agendar.
            </div>
          )}

          {selectedPatient && <PatientAccessibilityFields value={accessibilityByPatient[patientId] === undefined ? selectedPatient.acessibilidade : accessibilityByPatient[patientId]}
            onChange={(value) => setAccessibilityByPatient((current) => ({ ...current, [patientId]: value }))} disabled={saving || completed} />}
          <label><input type="checkbox" checked={usarPacote} onChange={e => setUsarPacote(e.target.checked)} /> Usar saldo de pacote pago</label>
          <ManualAppointmentServiceFields services={servicosDisponiveis} selectedService={selectedService}
            onServiceChange={(value) => { setServiceKey(value); setDurationPreset(50); setCustomHours(''); setCustomMinutes(''); }}
            manualDuration={manualDuration} durationPreset={durationPreset}
            setDurationPreset={setDurationPreset} customHours={customHours} customMinutes={customMinutes}
            setCustomHours={setCustomHours} setCustomMinutes={setCustomMinutes} disabled={saving || completed}
            permiteDuracaoVariavel={permiteDuracaoVariavel} />

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-xs font-bold text-ink">
              Data *
              <input type="date" required min={todayAtClinic()} value={date} onChange={(event) => { const value = event.target.value; setDate(value); if (!customDue) setChargeDueDate(value); }} disabled={saving || completed} className="input mt-1.5 py-3 text-xs font-bold" />
            </label>
            <label className="text-xs font-bold text-ink">
              Horário de início *
              <input type="time" required value={time} onChange={(event) => { const value = event.target.value; setTime(value); if (!customDue) setChargeDueTime(value); }} disabled={saving || completed} className="input mt-1.5 py-3 text-xs font-bold" />
            </label>
          </div>

          <AppointmentFrequencyField
            value={frequency}
            initialDate={date}
            dates={recurrenceDates}
            time={time}
            disabled={saving || completed}
            onChange={(value) => { setFrequency(value); if (value === 'custom' && !customDates.length && date) setCustomDates([date]); }}
            onDatesChange={setCustomDates}
          />

          <ManualAppointmentChargeDue
            custeio={custeio}
            convenioNome={selectedPatient?.convenioNome}
            date={chargeDueDate}
            time={chargeDueTime}
            disabled={saving || completed}
            onDateChange={(value) => { setCustomDue(true); setChargeDueDate(value); }}
            onTimeChange={(value) => { setCustomDue(true); setChargeDueTime(value); }}
          />

          <ManualAppointmentModeFields value={mode} onChange={setMode} disabled={saving || completed} />

          <p className="rounded-2xl border border-psi-soft bg-psi-light/60 px-4 py-3 text-[11px] leading-relaxed text-psi-deep">
            Os horários serão registrados em Brasília com duração de <strong>{validDuration ? `${durationMinutes} min` : 'a definir'}</strong> ({selectedService.label}). {custeio === 'empresa'
              ? 'Cada sessão aparecerá nas notificações do sino.'
              : custeio === 'empresa_com_limite'
                ? 'Cada sessão aparecerá nas notificações do sino, e as cobradas do paciente terão cobrança própria.'
                : 'Cada sessão receberá sua própria cobrança e aparecerá nas notificações do sino.'}
          </p>
          </div>

          <ManualAppointmentActions
            success={completed}
            saving={saving}
            disabled={
              saving ||
              eligible.length === 0 ||
              recurrenceDates.length === 0 ||
              (adminMode && (!selectedPatient || !selectedPatient.primaryProfessionalId))
            }
            count={recurrenceDates.length}
            onClose={onClose}
          />
        </form>
      </section>
    </div>
  );
}
