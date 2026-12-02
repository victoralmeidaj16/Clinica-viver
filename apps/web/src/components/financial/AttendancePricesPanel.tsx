'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { chamarGestao } from '@/components/gestao/gestaoApi';
import { parseReaisToCents } from '@/components/patients/patientSessionPricingView';
import { ATTENDANCE_PRICE_ROWS, type AttendancePrices } from '@/lib/attendancePricing';

const API = '/api/application/gestao/precos-atendimento';
const COLUNAS = ['social', 'particular'] as const;
const rotulos = { social: 'Acessível / social', particular: 'Particular' };

function valorDoCampo(campos: FormData, nome: string): number | null {
  const valor = String(campos.get(nome) ?? '').trim();
  if (!/^\d+(?:[,.]\d{1,2})?$/.test(valor)) return null;
  return parseReaisToCents(valor.replace('.', ','));
}

export function AttendancePricesPanel() {
  const [tabela, setTabela] = useState<AttendancePrices>();
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [mensagem, setMensagem] = useState('');

  useEffect(() => {
    let ativo = true;
    chamarGestao<AttendancePrices>(API)
      .then((precos) => { if (ativo) setTabela(precos); })
      .catch(() => { if (ativo) setErro('Não foi possível carregar os preços padrão.'); });
    return () => { ativo = false; };
  }, []);

  async function salvar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const campos = new FormData(event.currentTarget);
    const precos = Object.fromEntries(ATTENDANCE_PRICE_ROWS.map(({ key }) => [key, {
      social: valorDoCampo(campos, `${key}-social`),
      particular: valorDoCampo(campos, `${key}-particular`),
    }]));
    setSalvando(true);
    setErro('');
    setMensagem('');
    try {
      setTabela(await chamarGestao<AttendancePrices>(API, precos, 'PUT'));
      setMensagem('Preços padrão salvos.');
    } catch (causa) {
      setErro(causa instanceof Error ? causa.message : 'Não foi possível salvar os preços padrão.');
    } finally {
      setSalvando(false);
    }
  }

  return (
    <details className="rounded-2xl border border-line bg-surface p-4">
      <summary className="cursor-pointer font-bold text-ink">Preços padrão dos serviços</summary>
      <p className="my-3 text-sm text-muted">A tabela passa a valer na vitrine e nos novos agendamentos. Os valores personalizados e os de convênio têm prioridade.</p>
      {erro && <p role="alert" className="mb-3 text-sm text-rose-700">{erro}</p>}
      {mensagem && <p role="status" className="mb-3 text-sm text-emerald-700">{mensagem}</p>}
      {!tabela && !erro && <p className="text-sm text-muted">Carregando preços…</p>}
      {tabela && (
        <form onSubmit={salvar} className="space-y-4">
          <fieldset disabled={salvando} className="divide-y divide-line">
            <legend className="sr-only">Preços em reais por serviço e modalidade</legend>
            {ATTENDANCE_PRICE_ROWS.map(({ key, label }) => (
              <div key={key} className="grid grid-cols-2 items-center gap-3 py-3 sm:grid-cols-3">
                <p className="col-span-2 text-sm font-semibold text-ink sm:col-span-1">{label}</p>
                {COLUNAS.map((coluna) => (
                  <label key={coluna} className="text-xs font-semibold text-muted">
                    {rotulos[coluna]} (R$)
                    <input
                      required
                      name={`${key}-${coluna}`}
                      aria-label={`${label}, ${rotulos[coluna]} (R$)`}
                      inputMode="decimal"
                      pattern="[0-9]+([,.][0-9]{1,2})?"
                      defaultValue={(tabela[key][coluna] / 100).toFixed(2).replace('.', ',')}
                      className="input mt-1 w-full"
                    />
                  </label>
                ))}
              </div>
            ))}
          </fieldset>
          <button type="submit" disabled={salvando} className="btn-primary">{salvando ? 'Salvando…' : 'Salvar preços padrão'}</button>
        </form>
      )}
    </details>
  );
}
