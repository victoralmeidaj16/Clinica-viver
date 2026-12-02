import { publicoAlvoCompativel } from '@thats-life/core';
import type { HabilitacaoAtendimento } from '@/lib/patientCareOptions';
import type { PatientAccessibility } from '@/lib/patientAccessibility';
import type { GenderValue } from '@/lib/gender';
import type { TurnoPreferencia } from '@/lib/turnos';

export type PatientRegistrationForm = {
  acessibilidade?: PatientAccessibility | null;
  nome: string; nomeSocial: string; whatsapp: string; whatsappConfirmacao: string;
  dataNascimento: string; idade: string; email: string; cpf: string; cep: string;
  numeroResidencia: string; logradouro: string; complemento: string; bairro: string; cidade: string; uf: string;
  possuiConvenio: 'SIM' | 'NAO'; convenioSelecionado: string; origem: string;
  turno: TurnoPreferencia | ''; paraQuemE: string; paraQuemEOutro: string;
  genero: GenderValue | ''; generoOutro: string; servicoKey: string; modalidade: string;
  opcaoAvaliacaoPsicologica: string;
  especificarNecessidades: boolean; necessidadesPaciente: string[];
  emergencyContactName: string; emergencyContactPhone: string; registrationNotes: string;
  /** Paciente do Projeto Acolhe: não ocupa vaga no limite de pacientes ativos. */
  projetoAcolhe: boolean;
};

export const EMPTY_PATIENT_REGISTRATION: PatientRegistrationForm = {
  nome: '', nomeSocial: '', whatsapp: '', whatsappConfirmacao: '', dataNascimento: '',
  idade: '', email: '', cpf: '', cep: '', numeroResidencia: '', logradouro: '', complemento: '', bairro: '', cidade: '', uf: '',
  possuiConvenio: 'NAO', convenioSelecionado: '', origem: '', turno: '', paraQuemE: '',
  paraQuemEOutro: '', genero: '', generoOutro: '',
  servicoKey: '', modalidade: '', opcaoAvaliacaoPsicologica: '',
  especificarNecessidades: false, necessidadesPaciente: [],
  emergencyContactName: '', emergencyContactPhone: '', registrationNotes: '',
  projetoAcolhe: false,
};

/** Paciente particular não tem convênio (decisão de 25/11/2026), como na vitrine. */
export const modalidadeAceitaConvenio = (modalidade: string) => !modalidade.toUpperCase().includes('PARTICULAR');

export function escolherModalidade(form: PatientRegistrationForm, modalidade: string): PatientRegistrationForm {
  return modalidadeAceitaConvenio(modalidade)
    ? { ...form, modalidade }
    : { ...form, modalidade, possuiConvenio: 'NAO', convenioSelecionado: '' };
}

/** O que o ViaCEP devolve e a tela mostra para conferência. */
export interface EnderecoDoCep {
  logradouro: string;
  bairro: string;
  cidade: string;
  uf: string;
}

export const ENDERECO_VAZIO: EnderecoDoCep = { logradouro: '', bairro: '', cidade: '', uf: '' };

/** Endereço a partir do CEP, enviado ao cadastro clínico e à triagem manual. */
export async function buscarEnderecoPorCep(cep: string): Promise<EnderecoDoCep | null> {
  const limpo = cep.replace(/\D/g, '');
  if (limpo.length !== 8) return null;
  try {
    const resposta = await fetch(`https://viacep.com.br/ws/${limpo}/json/`);
    if ('ok' in resposta && !resposta.ok) return null;
    const dados = (await resposta.json()) as {
      erro?: boolean | string; logradouro?: string; bairro?: string; localidade?: string; uf?: string;
    };
    if (dados.erro) return null;
    return {
      logradouro: dados.logradouro ?? '',
      bairro: dados.bairro ?? '',
      cidade: dados.localidade ?? '',
      uf: dados.uf ?? '',
    };
  } catch {
    return null;
  }
}

export const PATIENT_AUDIENCES = ['Criança', 'Adolescente', 'Homem', 'Mulher', 'Idoso', 'Casal', 'Família', 'Grupo', 'Outro'] as const;
export const PATIENT_ORIGINS = ['Facebook', 'Instagram', 'Google', 'Whatsapp', 'Sou aluno', 'Conveniado', 'Indicação', 'Outros'] as const;
export { PATIENT_SERVICES, PATIENT_MODALITIES, serviceName, modalitiesForService } from '@/lib/patientCareOptions';

export function audiencesForService(
  serviceKey?: string | null,
  habilitacao?: HabilitacaoAtendimento | null,
): readonly string[] {
  const base = serviceKey === 'PSICOTERAPIA_CASAL'
    ? (['Casal', 'Outro'] as const)
    : serviceKey === 'AVALIACAO'
      ? (['Criança', 'Adolescente', 'Homem', 'Mulher', 'Idoso'] as const)
      : (['Criança', 'Adolescente', 'Homem', 'Mulher', 'Idoso', 'Outro'] as const);
  if (habilitacao === undefined) return base;
  if (habilitacao === null || habilitacao.status !== 'APROVADO') return [];
  if (!habilitacao.publicoAlvo?.length) return base;
  return base.filter((item) => publicoAlvoCompativel(habilitacao.publicoAlvo, item));
}
export { maskCpf, validCpf } from '@/lib/cpf';

export { maskBrazilPhoneInput as maskPhone } from '@/lib/brazilPhone';

export function maskCep(value: string): string {
  return value.replace(/\D/g, '').replace(/^(\d{5})(\d)/, '$1-$2').slice(0, 9);
}
