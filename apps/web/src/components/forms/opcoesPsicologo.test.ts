import { describe, expect, it } from 'vitest';
import { opcoesAtendimentoDaPos, POS_GRADUACOES_VIVER_MAIS } from './opcoesPsicologo';

describe('opcoesAtendimentoDaPos', () => {
  const publicoAmplo = [
    'Criança', 'Adolescente', 'Homens', 'Idoso', 'Casais', 'Família', 'Mulheres', 'Grupo', 'Outro',
  ];
  const servicosAmplos = [
    'Atendimento Psicológico',
    'Orientação Parental',
    'Orientação Vocacional e Profissional',
  ];
  const cursosAmplos = [
    'Programa de Estudos e Pós-graduação em Psicanálise',
    'Formação e Pós-graduação em Psicodrama',
    'Formação e Pós-graduação em Psicologia Existencialista Clínica',
    'Formação e Pós-graduação em Psicologia Junguiana Clínica',
    'Pós-graduação em Psicoterapia da Sexualidade',
    'Formação e Pós-graduação em Terapia Cognitivo-Comportamental',
    'Pós-graduação em Terapias Cognitivo-Comportamentais de Terceira Geração',
    'Formação e Pós-graduação em Terapia Familiar Sistêmica',
    'Formação e Pós-graduação em Psicodrama Didata e Psicoterapeuta do Aluno - Nível II',
    'Formação e Pós-graduação em Psicodrama Didata Orientador e Supervisor - Nível III',
    'Pós-graduação em Inovações e Atualizações em Psicologia Clínica',
    'Pós-graduação em Psicopatologia e Neurodivergências',
  ];

  it('lista os 17 cursos da especificação, incluindo Inovações e Psicopatologia', () => {
    expect(POS_GRADUACOES_VIVER_MAIS).toHaveLength(17);
    expect(POS_GRADUACOES_VIVER_MAIS).toContain('Pós-graduação em Inovações e Atualizações em Psicologia Clínica');
    expect(POS_GRADUACOES_VIVER_MAIS).toContain('Pós-graduação em Psicopatologia e Neurodivergências');
  });

  it.each(cursosAmplos)('oferece a configuração ampla para %s', (curso) => {
    expect(opcoesAtendimentoDaPos(curso)).toEqual({
      tempos: [50, 90],
      duracaoVariavel: false,
      servicos: servicosAmplos,
      publico: publicoAmplo,
    });
  });

  it.each([
    'Pós-graduação em Psicologia Perinatal e Parentalidade',
    'Pós-graduação em Psicoterapia de Casal e Família',
    'Pós-graduação em Psicoterapia Infantil e de Adolescentes',
  ])('restringe %s às modalidades definidas pela coordenação', (curso) => {
    expect(opcoesAtendimentoDaPos(curso)).toEqual({
      tempos: [50, 90],
      duracaoVariavel: false,
      servicos: [
        'Atendimento Psicológico',
        'Orientação Parental',
        'Orientação Vocacional e Profissional',
      ],
      publico: publicoAmplo,
    });
  });

  it('aplica o grupo restrito quando Perinatal é a segunda pós', () => {
    expect(opcoesAtendimentoDaPos(
      'Pós-graduação em Psicoterapia de Casal e Família',
      'Pós-graduação em Psicologia Perinatal e Parentalidade',
    )).toEqual({ tempos: [50, 90], duracaoVariavel: false, servicos: [
      'Atendimento Psicológico', 'Orientação Parental', 'Orientação Vocacional e Profissional',
    ], publico: publicoAmplo });
  });

  it('preserva o grupo amplo quando outra pós pertence a ele', () => {
    expect(opcoesAtendimentoDaPos(
      'Pós-graduação em Psicologia Perinatal e Parentalidade',
      'Programa de Estudos e Pós-graduação em Psicanálise',
    )).toEqual({ tempos: [50, 90], duracaoVariavel: false, servicos: servicosAmplos, publico: publicoAmplo });
  });

  it('aplica as mesmas regras quando o curso está na segunda pós', () => {
    expect(opcoesAtendimentoDaPos(undefined, 'Pós-graduação em Psicoterapia Infantil e de Adolescentes')?.servicos)
      .toEqual([
        'Atendimento Psicológico',
        'Orientação Parental',
        'Orientação Vocacional e Profissional',
      ]);
    expect(opcoesAtendimentoDaPos(undefined, 'Pós-graduação em Neuropsicologia Clínica')?.publico)
      .toEqual(['Adolescente', 'Criança', 'Idoso', 'Homens', 'Mulheres']);
  });

  it.each([
    'Pós-graduação em Avaliação Psicológica',
    'Pós-graduação em Neuropsicologia Clínica',
  ])('restringe %s à avaliação psicológica', (posGraduacao) => {
    expect(opcoesAtendimentoDaPos(posGraduacao)).toEqual({
      tempos: [],
      duracaoVariavel: true,
      servicos: ['Avaliação Psicológica'],
      publico: ['Adolescente', 'Criança', 'Idoso', 'Homens', 'Mulheres'],
    });
  });

  it('soma os serviços das duas formações quando avaliação acompanha uma formação ampla (§§ 2.01–2.02)', () => {
    expect(opcoesAtendimentoDaPos(
      'Programa de Estudos e Pós-graduação em Psicanálise',
      'Pós-graduação em Neuropsicologia Clínica'
    )).toEqual({
      tempos: [],
      duracaoVariavel: true,
      servicos: [...servicosAmplos, 'Avaliação Psicológica'],
      publico: publicoAmplo,
    });
  });

  it('soma os serviços de formação restrita e avaliação quando cursadas juntas', () => {
    expect(opcoesAtendimentoDaPos(
      'Pós-graduação em Psicologia Perinatal e Parentalidade',
      'Pós-graduação em Avaliação Psicológica'
    )).toEqual({
      tempos: [],
      duracaoVariavel: true,
      servicos: [
        'Atendimento Psicológico',
        'Orientação Parental',
        'Orientação Vocacional e Profissional',
        'Avaliação Psicológica',
      ],
      publico: publicoAmplo,
    });
  });
});
