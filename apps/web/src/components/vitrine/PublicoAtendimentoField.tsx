'use client';

import type { PublicoVitrine } from '@thats-life/core';

interface PublicoAtendimentoFieldProps {
  opcoes: readonly PublicoVitrine[];
  value: string;
  outroValue: string;
  onChange: (value: PublicoVitrine) => void;
  onOutroChange: (value: string) => void;
}

const IDADES: Partial<Record<PublicoVitrine, string>> = {
  'Mulher adulta': '18 a 59 anos',
  'Homem adulto': '18 a 59 anos',
  'Pessoa idosa': '60 anos ou mais',
  'Criança': 'Até 11 anos',
  'Adolescente': '12 a 17 anos',
};

export function PublicoAtendimentoField({
  opcoes,
  value,
  outroValue,
  onChange,
  onOutroChange,
}: PublicoAtendimentoFieldProps) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">Selecione quem vai receber o atendimento, mesmo que você esteja preenchendo por outra pessoa.</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {opcoes.map((opcao) => (
          <button
            key={opcao}
            type="button"
            aria-pressed={value === opcao}
            onClick={() => onChange(opcao)}
            className={`rounded-xl border p-3 text-left text-xs font-bold transition-all ${
              value === opcao
                ? 'border-psi-vibrant bg-psi-soft text-psi-darkest'
                : 'border-line bg-white text-muted hover:border-psi-soft'
            }`}
          >
            {opcao}
            {IDADES[opcao] && <span className="mt-1 block text-xs font-normal">{IDADES[opcao]}</span>}
          </button>
        ))}
      </div>

      {value === 'Outro' && opcoes.includes('Outro') && (
        <input
          value={outroValue}
          onChange={(event) => onOutroChange(event.target.value)}
          placeholder="Especifique para quem é o atendimento"
          aria-label="Especifique para quem é o atendimento"
          className="input text-xs"
        />
      )}
    </div>
  );
}
