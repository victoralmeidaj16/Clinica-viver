'use client';
import { PatientAccessibilityFields } from './PatientAccessibilityFields';

import { useRef, useState } from 'react';
import { GenderFields } from '@/components/forms/GenderFields';
import { TurnoPreferenceField } from '@/components/forms/TurnoPreferenceField';
import { NecessidadesSelector, OPCOES_AVALIACAO_PSICOLOGICA } from '@/components/forms/necessidades';
import { audiencesForService, buscarEnderecoPorCep, escolherModalidade, modalidadeAceitaConvenio, PATIENT_ORIGINS, maskCep, maskCpf, maskPhone, modalitiesForService, validCpf, type PatientRegistrationForm } from './patientRegistration';
import { servicesForRegistration, type HabilitacaoAtendimento } from '@/lib/patientCareOptions';

interface Props {
  form: PatientRegistrationForm;
  setForm: React.Dispatch<React.SetStateAction<PatientRegistrationForm>>;
  convenios: readonly string[];
  /** A lista ainda está sendo buscada: o select existe, mas não dá para escolher. */
  conveniosCarregando: boolean;
  /** A busca falhou ou voltou vazia — só aí o campo aceita texto livre. */
  conveniosIndisponiveis: boolean;
  temNomeSocial: boolean;
  onTemNomeSocialChange: (value: boolean) => void;
  habilitacao: HabilitacaoAtendimento | null;
}

const field = 'input';

export function PatientRegistrationFields({ form, setForm, convenios, conveniosCarregando, conveniosIndisponiveis, temNomeSocial, onTemNomeSocialChange, habilitacao, cpfOpcional = false }: Props & {
  /** Menor identificado pelo CPF do responsável (seção 15). */
  cpfOpcional?: boolean;
}) {
  const [buscandoCep, setBuscandoCep] = useState(false);
  const [cepConsultado, setCepConsultado] = useState(false);
  const [cepNaoEncontrado, setCepNaoEncontrado] = useState(false);
  const cepRequest = useRef(0);

  const update = <K extends keyof PatientRegistrationForm>(key: K, value: PatientRegistrationForm[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  /** O endereço aparece assim que o CEP fecha oito dígitos e segue editável. */
  const handleCepChange = async (valor: string) => {
    const mascarado = maskCep(valor);
    setForm((current) => ({
      ...current,
      cep: mascarado,
      logradouro: '', complemento: '', bairro: '', cidade: '', uf: '',
    }));
    if (mascarado.replace(/\D/g, '').length !== 8) {
      cepRequest.current += 1;
      setBuscandoCep(false);
      setCepConsultado(false);
      setCepNaoEncontrado(false);
      return;
    }
    const requestId = ++cepRequest.current;
    setBuscandoCep(true);
    setCepConsultado(true);
    setCepNaoEncontrado(false);
    const encontrado = await buscarEnderecoPorCep(mascarado);
    if (requestId !== cepRequest.current) return;
    if (encontrado) {
      // Quem começou a preencher manualmente durante a consulta não perde o
      // que digitou quando a resposta chega.
      setForm((current) => ({
        ...current,
        logradouro: current.logradouro || encontrado.logradouro,
        bairro: current.bairro || encontrado.bairro,
        cidade: current.cidade || encontrado.cidade,
        uf: current.uf || encontrado.uf,
      }));
    }
    setCepConsultado(true);
    setCepNaoEncontrado(!encontrado);
    setBuscandoCep(false);
  };

  const handleServiceChange = (serviceKey: string) => {
    setForm((current) => {
      const permitidos = audiencesForService(serviceKey, habilitacao);
      let paraQuemE = current.paraQuemE;
      if (serviceKey === 'ORIENTACAO_PARENTAL') {
        paraQuemE = '';
      } else if (serviceKey === 'PSICOTERAPIA_CASAL') {
        if (paraQuemE !== 'Casal' && paraQuemE !== 'Outro') {
          paraQuemE = permitidos.includes('Casal') ? 'Casal' : '';
        } else if (!permitidos.includes(paraQuemE)) {
          paraQuemE = '';
        }
      } else if (!permitidos.includes(paraQuemE)) {
        paraQuemE = '';
      }
      return {
        ...current,
        servicoKey: serviceKey,
        modalidade: '',
        opcaoAvaliacaoPsicologica: '',
        paraQuemE,
      };
    });
  };

  return <div className="space-y-4">
    <div className="grid gap-3 sm:grid-cols-2">
      <div><label className="mb-1 block font-bold text-ink">Serviço *</label><select className={field} required disabled={!habilitacao} value={form.servicoKey} onChange={(e) => handleServiceChange(e.target.value)}><option value="">Selecione</option>{servicesForRegistration(habilitacao).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
      <div><label className="mb-1 block font-bold text-ink">Modalidade *</label><select className={field} required disabled={!form.servicoKey || !habilitacao} value={form.modalidade} onChange={(e) => { const modalidade = e.target.value; setForm((current) => escolherModalidade(current, modalidade)); }}><option value="">Selecione</option>{modalitiesForService(form.servicoKey, habilitacao).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
    </div>

    <div>
      <label className="mb-1 block font-bold text-ink">Nome completo *</label>
      <input className={field} required value={form.nome} onChange={(e) => update('nome', e.target.value)} placeholder="Nome completo" />
      <label className="mt-2 flex cursor-pointer items-center gap-2 font-semibold text-ink"><input type="checkbox" checked={temNomeSocial} onChange={(e) => onTemNomeSocialChange(e.target.checked)} className="h-4 w-4 accent-primary" />Possui nome social?</label>
    </div>
    {form.servicoKey === 'AVALIACAO' && <div><label className="mb-1 block font-bold text-ink">Objetivo da avaliação psicológica *</label><select className={field} required value={form.opcaoAvaliacaoPsicologica} onChange={(e) => update('opcaoAvaliacaoPsicologica', e.target.value)}><option value="">Selecione</option>{OPCOES_AVALIACAO_PSICOLOGICA.map((item) => <option key={item}>{item}</option>)}</select></div>}
    {temNomeSocial && <div><label className="mb-1 block font-bold text-ink">Nome social <span className="font-normal text-muted">(como prefere ser chamado)</span></label><input className={field} value={form.nomeSocial} onChange={(e) => update('nomeSocial', e.target.value)} placeholder="Digite o nome social" /></div>}
    <div className="grid gap-3 sm:grid-cols-2">
      <div><label className="mb-1 block font-bold text-ink">Telefone *</label><input className={field} required value={form.whatsapp} onChange={(e) => update('whatsapp', maskPhone(e.target.value))} placeholder="(00) 00000-0000" /></div>
      <div><label className="mb-1 block font-bold text-ink">Confirme o telefone *</label><input className={field} required value={form.whatsappConfirmacao} onChange={(e) => update('whatsappConfirmacao', maskPhone(e.target.value))} placeholder="(00) 00000-0000" /></div>
    </div>
    <div className="grid gap-3 sm:grid-cols-3">
      <div><label className="mb-1 block font-bold text-ink">Data de nascimento <span className="font-normal text-muted">(opcional)</span></label><input type="date" className={field} value={form.dataNascimento} onChange={(e) => update('dataNascimento', e.target.value)} /></div>
      <div><label className="mb-1 block font-bold text-ink">Idade <span className="font-normal text-muted">(opcional)</span></label><input inputMode="numeric" className={field} value={form.idade} onChange={(e) => update('idade', e.target.value.replace(/\D/g, '').slice(0, 3))} placeholder="Ex: 34" /></div>
      <div><label className="mb-1 block font-bold text-ink">E-mail *</label><input type="email" className={field} required value={form.email} onChange={(e) => update('email', e.target.value)} placeholder="paciente@email.com" /></div>
    </div>
    <GenderFields idPrefix="cadastro-interno-paciente" gender={form.genero} other={form.generoOutro} onGenderChange={(value) => update('genero', value)} onOtherChange={(value) => update('generoOutro', value)} />
    <div className="grid gap-3 sm:grid-cols-3">
      <div>
        <label className="mb-1 block font-bold text-ink">CPF {cpfOpcional ? <span className="font-normal text-muted">(do responsável)</span> : '*'}</label>
        <input
          className={`${field} ${form.cpf.length === 14 && !validCpf(form.cpf) ? 'border-rose-400 bg-rose-50/40 text-rose-900 focus:border-rose-600' : ''}`}
          required={!cpfOpcional}
          maxLength={14}
          value={form.cpf}
          onChange={(e) => update('cpf', maskCpf(e.target.value))}
          placeholder="000.000.000-00"
        />
        {form.cpf.length === 14 && !validCpf(form.cpf) && (
          <p className="mt-1 text-[11px] font-semibold text-rose-600">CPF inválido.</p>
        )}
      </div>
      <div>
        <label className="mb-1 block font-bold text-ink">CEP *</label>
        <input className={field} required value={form.cep} onChange={(e) => void handleCepChange(e.target.value)} placeholder="00000-000" />
        {buscandoCep && <p className="mt-1 text-[11px] font-semibold text-muted">Buscando endereço…</p>}
      </div>
      <div><label className="mb-1 block font-bold text-ink">Nº residência *</label><input className={field} required value={form.numeroResidencia} onChange={(e) => update('numeroResidencia', e.target.value)} placeholder="123 ou Apto 4" /></div>
    </div>
    {cepConsultado && <div className="space-y-3 rounded-xl border border-line bg-canvas p-3">
      <div>
        <p className="font-bold text-ink">Endereço para cadastro e nota fiscal</p>
        <p className={`mt-0.5 text-[11px] font-semibold ${cepNaoEncontrado ? 'text-amber-700' : 'text-muted'}`}>
          {buscandoCep
            ? 'Consultando o CEP… Você também pode preencher os campos manualmente.'
            : cepNaoEncontrado
              ? 'Não foi possível localizar o CEP. Preencha todos os campos manualmente.'
              : 'Endereço localizado. Confira e edite os dados, se necessário, antes de salvar.'}
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="sm:col-span-2"><label className="mb-1 block font-bold text-ink">Rua / logradouro *</label><input className={field} required value={form.logradouro} onChange={(e) => update('logradouro', e.target.value)} placeholder="Nome da rua" /></div>
        <div><label className="mb-1 block font-bold text-ink">Bairro *</label><input className={field} required value={form.bairro} onChange={(e) => update('bairro', e.target.value)} /></div>
        <div><label className="mb-1 block font-bold text-ink">Complemento <span className="font-normal text-muted">(opcional)</span></label><input className={field} value={form.complemento} onChange={(e) => update('complemento', e.target.value)} placeholder="Apto, bloco…" /></div>
        <div><label className="mb-1 block font-bold text-ink">Cidade *</label><input className={field} required value={form.cidade} onChange={(e) => update('cidade', e.target.value)} /></div>
        <div><label className="mb-1 block font-bold text-ink">Estado (UF) *</label><input className={field} required maxLength={2} value={form.uf} onChange={(e) => update('uf', e.target.value.replace(/[^a-z]/gi, '').toUpperCase())} placeholder="SP" /></div>
      </div>
    </div>}
    {/* Paciente particular não tem convênio: a pergunta só aparece fora do particular, como na vitrine. */}
    {modalidadeAceitaConvenio(form.modalidade) && <fieldset><legend className="mb-2 font-bold text-ink">Conveniado com empresa parceira? *</legend><div className="flex gap-5">{(['SIM', 'NAO'] as const).map((value) => <label key={value} className="flex items-center gap-2"><input type="radio" name="possuiConvenioInterno" checked={form.possuiConvenio === value} onChange={() => setForm((current) => ({ ...current, possuiConvenio: value, convenioSelecionado: value === 'NAO' ? '' : current.convenioSelecionado }))} className="accent-primary" />{value === 'SIM' ? 'Sim' : 'Não'}</label>)}</div></fieldset>}
    {/*
      O convênio é escolhido da lista de empresas parceiras, como na vitrine.
      O texto livre só aparece quando a lista realmente não veio: antes, o
      campo caía em `input` enquanto a busca estava em andamento, e quem
      cadastrava digitava o nome da empresa à mão sem saber que havia lista —
      gerando um nome que não casa com nenhum convênio no faturamento.
    */}
    {modalidadeAceitaConvenio(form.modalidade) && form.possuiConvenio === 'SIM' && <div>
      <label className="mb-1 block font-bold text-ink">Selecione o convênio *</label>
      {conveniosIndisponiveis ? <>
        <input className={field} required value={form.convenioSelecionado} onChange={(e) => update('convenioSelecionado', e.target.value)} placeholder="Nome da empresa" />
        <p className="mt-1 text-[11px] font-semibold text-amber-700">A lista de convênios não carregou. Informe a empresa pelo nome — confira a grafia, porque ela não será casada automaticamente com o cadastro do convênio.</p>
      </> : <select className={field} required={!conveniosCarregando} disabled={conveniosCarregando} value={form.convenioSelecionado} onChange={(e) => update('convenioSelecionado', e.target.value)}>
        <option value="">{conveniosCarregando ? 'Carregando convênios…' : 'Selecione'}</option>
        {convenios.map((item) => <option key={item}>{item}</option>)}
      </select>}
    </div>}
    {form.servicoKey !== 'ORIENTACAO_PARENTAL' && <div>
      <label className="mb-2 block font-bold text-ink">Para quem é o atendimento? <span className="font-normal text-muted">(opcional)</span></label>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{audiencesForService(form.servicoKey, habilitacao).map((item) => <button key={item} type="button" onClick={() => update('paraQuemE', form.paraQuemE === item ? '' : item)} className={`rounded-xl border p-2.5 text-left font-semibold transition ${form.paraQuemE === item ? 'border-primary bg-primary/10 text-primary' : 'border-line bg-white text-ink hover:bg-canvas'}`}>{item}</button>)}</div>

      {form.paraQuemE === 'Outro' && <input className={`${field} mt-2`} required value={form.paraQuemEOutro} onChange={(e) => update('paraQuemEOutro', e.target.value)} placeholder="Especifique para quem é o atendimento" />}
    </div>}
    {/*
      As necessidades vinham fixas como "não especificadas" no cadastro
      interno: o psicólogo preenchia o formulário inteiro e o campo que a
      vitrine usa como filtro chegava vazio ao servidor, sem nenhum lugar na
      tela onde pudesse ser informado.
    */}
    <PatientAccessibilityFields value={form.acessibilidade} onChange={(value) => update('acessibilidade', value)} />
    <NecessidadesSelector
      prefix="cadastro-interno-paciente"
      titulo="Deseja especificar a necessidade do paciente?"
      subtitulo="Usado como filtro. Selecione uma ou mais."
      especificar={form.especificarNecessidades}
      onEspecificarChange={(value) => setForm((current) => ({
        ...current,
        especificarNecessidades: value,
        necessidadesPaciente: value ? current.necessidadesPaciente : [],
      }))}
      selecionados={form.necessidadesPaciente}
      onSelecionadosChange={(lista) => update('necessidadesPaciente', lista)}
    />
    <div className="grid gap-3 sm:grid-cols-2">
      <div><label className="mb-1 block font-bold text-ink">Contato de emergência <span className="font-normal text-muted">(opcional)</span></label><input className={field} value={form.emergencyContactName} onChange={(e) => update('emergencyContactName', e.target.value)} placeholder="Nome e vínculo" /></div>
      <div><label className="mb-1 block font-bold text-ink">Telefone de emergência <span className="font-normal text-muted">(opcional)</span></label><input className={field} value={form.emergencyContactPhone} onChange={(e) => update('emergencyContactPhone', maskPhone(e.target.value))} placeholder="(00) 00000-0000" /></div>
    </div>
    <div><label className="mb-1 block font-bold text-ink">Observações cadastrais <span className="font-normal text-muted">(opcional)</span></label><textarea className={field} rows={3} value={form.registrationNotes} onChange={(e) => update('registrationNotes', e.target.value)} placeholder="Informações administrativas; não use este campo para evolução clínica." /></div>
    <div className="grid gap-3 sm:grid-cols-2">
      <div><label className="mb-1 block font-bold text-ink">Como conheceu a clínica? <span className="font-normal text-muted">(opcional)</span></label><select className={field} value={form.origem} onChange={(e) => update('origem', e.target.value)}><option value="">Não informado</option>{PATIENT_ORIGINS.map((item) => <option key={item}>{item}</option>)}</select></div>
      <TurnoPreferenceField required={false} value={form.turno} onChange={(value) => update('turno', value)}
        description="Preferência de horário para combinar as sessões. O paciente será atendido por você." />
    </div>
    <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-line p-3 font-semibold text-ink">
      <input type="checkbox" checked={form.projetoAcolhe} onChange={(e) => update('projetoAcolhe', e.target.checked)} className="mt-0.5 h-4 w-4 accent-primary" />
      <span>Paciente do Projeto Acolhe<span className="mt-0.5 block font-normal text-muted">Não ocupa vaga no seu limite de pacientes ativos.</span></span>
    </label>
  </div>;
}
