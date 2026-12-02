import 'server-only';
import type { PoolConnection } from 'mysql2/promise';
import { DEFAULT_ATTENDANCE_PRICES, parseAttendancePrices } from '@/lib/attendancePricing';
import { lerValorConfigurado } from '@/server/persistence/mysql/configuracaoGestaoRepository';
import { getMysqlPool, isMysqlConfigured } from '@/server/oci/runtime';
import { gravarConfiguracaoGestao, lerConfiguracaoGestao } from './configuracaoGestao';
import { ApplicationError } from './http';
import type { AutorDaSessao } from './autorGestao';

const CHAVE = 'precos_padrao_atendimento';

export async function precosConfigurados(organizacao: string, connection?: PoolConnection) {
  const valor = connection || isMysqlConfigured()
    ? await lerValorConfigurado(connection ?? getMysqlPool(), organizacao, CHAVE)
    : (await lerConfiguracaoGestao(organizacao, CHAVE)).valor;
  return parseAttendancePrices(valor);
}

export async function salvarPrecosAtendimento(organizacao: string, valor: unknown, autor: AutorDaSessao) {
  const tabela = parseAttendancePrices(valor);
  if (!tabela) throw new ApplicationError('INVALID_INPUT', 'Informe um valor válido e maior que zero para cada serviço e modalidade.', 400);
  await gravarConfiguracaoGestao(organizacao, CHAVE, tabela, autor, new Date(), DEFAULT_ATTENDANCE_PRICES);
  return tabela;
}
