import 'server-only';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { publicoAlvoCompativel } from '@thats-life/core/src/viverMaisAudience';
import { publicoDoPedido } from '@/lib/publicoPaciente';
import { getMysqlPool, isMysqlConfigured } from '@/server/oci/runtime';
import { getCaptureRepository } from '@/server/persistence/captureRepository';
import { instituicaoId } from '@/server/persistence/mysql/mappers';

export async function publicoDoVinculo(organizationId: string, patientId: string): Promise<string | undefined> {
  if (isMysqlConfigured()) {
    const [rows] = await getMysqlPool().execute<RowDataPacket[]>(
      `SELECT t.para_quem_e, t.genero, t.idade, CAST(pa.data_nascimento AS CHAR) AS nascimento
         FROM clinica_triagens_pacientes t
         LEFT JOIN clinica_organizacoes o ON o.instituicao_id = t.instituicao_id AND o.ref_core = t.organizacao_ref
         LEFT JOIN clinica_pacientes pa ON pa.instituicao_id = t.instituicao_id AND pa.organizacao_id = o.id AND pa.ref_core = t.paciente_ref
        WHERE t.instituicao_id = ? AND t.organizacao_ref = ? AND t.paciente_ref = ?
        ORDER BY t.atualizado_em DESC, t.id DESC LIMIT 1`,
      [instituicaoId(), organizationId, patientId],
    );
    const row = rows[0];
    return row && publicoDoPedido({ paraQuemE: row.para_quem_e ?? undefined, genero: row.genero, idade: row.idade, dataNascimento: row.nascimento ?? undefined });
  }

  const demoOrganizationId = process.env.ORGANIZATION_ID?.trim() || process.env.NEXT_PUBLIC_ORGANIZATION_ID?.trim() || 'org-demo';
  if (organizationId !== demoOrganizationId) return undefined;
  const { triagensPacientes } = await getCaptureRepository().read();
  const triagem = triagensPacientes.filter((item) => item.pacienteRef === patientId)
    .sort((a, b) => Date.parse(b.criadoEm) - Date.parse(a.criadoEm))[0];
  return triagem && publicoDoPedido(triagem);
}

/** A reserva usa o cadastro vigente da clínica, inclusive para vínculos criados antes do filtro da vitrine. */
export async function profissionalAtendePublico(
  organizationId: string, professionalId: string, publico: string | undefined, transaction?: PoolConnection,
): Promise<boolean> {
  const db: PoolConnection | Pool = transaction ?? getMysqlPool();
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT publico_alvo FROM clinica_cadastros_psicologos
      WHERE instituicao_id = ? AND organizacao_ref = ? AND profissional_ref = ?
      ORDER BY atualizado_em DESC, id DESC LIMIT 1${transaction ? ' FOR UPDATE' : ''}`,
    [instituicaoId(), organizationId, professionalId],
  );
  if (!rows[0]) return true;
  const salvo: unknown = rows[0]?.publico_alvo;
  const lista: unknown = typeof salvo === 'string' ? JSON.parse(salvo) : salvo;
  const publicos = Array.isArray(lista) ? lista.filter((item): item is string => typeof item === 'string') : [];
  if (!publico?.trim()) return publicos.length === 0;
  return publicoAlvoCompativel(publicos, publico);
}
