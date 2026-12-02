import 'server-only';
import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { instituicaoId } from '@/server/persistence/mysql/mappers';

/** Crédito de convênio que a sessão deve ter: 70% da cobrança ativa da empresa, ou nada sem ela. */
export function creditoEmpresarialDevido(cobrancaAtivaCentavos: number | null): number {
  return cobrancaAtivaCentavos === null ? 0 : Math.round(cobrancaAtivaCentavos * 0.7);
}

export interface CorrecaoDeCredito {
  organizationId: string;
  /** Referências pelas quais a cobrança e o crédito da sessão podem ter sido gravados. */
  sessaoRefs: readonly string[];
  /** Chave única desta correção, para não gravar o mesmo ajuste duas vezes. */
  correcaoRef: string;
  autorRef?: string;
  justificativa: string;
}

/**
 * Alinha o crédito de convênio de uma sessão realizada à cobrança da empresa
 * depois de uma correção administrativa de pagador ou valor (§§ 7.07 e 13.02).
 *
 * O crédito original é um fato histórico e não é reescrito: a diferença entra
 * como ajuste com autor e justificativa, como as decisões da Gestão (§ 11.07).
 * Sem isso, trocar o pagador para o paciente deixava o crédito do convênio de
 * pé, e o pagamento do paciente gerava um segundo crédito para a mesma sessão.
 * Roda dentro da transação da edição, que já mantém as cobranças travadas.
 */
export async function reconciliarCreditoEmpresarial(connection: PoolConnection, correcao: CorrecaoDeCredito): Promise<number> {
  const escopo = [instituicaoId(), correcao.organizationId];
  const refs = [...new Set(correcao.sessaoRefs)];
  const [creditos] = await connection.query<RowDataPacket[]>(
    `SELECT id, credito_centavos, cobranca_ref, sessao_ref, paciente_ref, profissional_ref
       FROM financeiro_creditos_educacionais
      WHERE instituicao_id = ? AND organizacao_ref = ? AND origem = 'company_session' AND origem_ref IN (?)
      LIMIT 1 FOR UPDATE`,
    [...escopo, refs]
  );
  const original = creditos[0];
  if (!original) return 0;
  const [[ajustes]] = await connection.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(credito_centavos), 0) AS ajustes FROM financeiro_creditos_educacionais
      WHERE instituicao_id = ? AND organizacao_ref = ? AND origem = 'adjustment' AND original_id = ?`,
    [...escopo, original.id]
  );
  const [ativas] = await connection.query<RowDataPacket[]>(
    `SELECT valor_centavos AS valor_empresa_ativa FROM financeiro_cobrancas
      WHERE instituicao_id = ? AND organizacao_ref = ? AND sessao_ref IN (?)
        AND (convenio_ref IS NOT NULL OR fatura_convenio_ref IS NOT NULL) AND status <> 'cancelled'
      ORDER BY criado_em DESC LIMIT 1`,
    [...escopo, refs]
  );
  const ativa = ativas[0] ? Number(ativas[0].valor_empresa_ativa) : null;
  const atual = Number(original.credito_centavos) + Number(ajustes?.ajustes ?? 0);
  const diferenca = creditoEmpresarialDevido(ativa) - atual;
  if (!Number.isSafeInteger(diferenca) || diferenca === 0) return 0;
  await connection.execute(
    `INSERT INTO financeiro_creditos_educacionais
       (id, instituicao_id, organizacao_ref, origem, origem_ref, cobranca_ref, sessao_ref, paciente_ref, profissional_ref,
        competencia_em, base_centavos, credito_centavos, original_id, evento_ref, autor_ref, justificativa)
     VALUES (?, ?, ?, 'adjustment', ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), 0, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [randomUUID(), ...escopo, correcao.correcaoRef, original.cobranca_ref, original.sessao_ref, original.paciente_ref,
      original.profissional_ref, diferenca, original.id, correcao.correcaoRef, correcao.autorRef ?? null,
      correcao.justificativa.slice(0, 500)]
  );
  return diferenca;
}
