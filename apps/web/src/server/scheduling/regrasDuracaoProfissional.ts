import 'server-only';

import { regrasDuracaoSessao, type RegrasDuracaoSessao } from '@/lib/duracaoSessao';
import { getCaptureRepository } from '@/server/persistence/captureRepository';

/**
 * Regras de duração de um profissional: cadastro (com as permissões efetivas
 * dos cursos válidos) somado aos serviços habilitados na agenda.
 */
export async function regrasDuracaoDoProfissional(
  professionalId: string,
  servicosHabilitados: readonly string[] | undefined
): Promise<RegrasDuracaoSessao> {
  const captacao = await getCaptureRepository().read();
  const cadastro = captacao.cadastrosPsicologos.find((psi) => psi.profissionalRef === professionalId);
  return regrasDuracaoSessao({ ...cadastro, servicosHabilitados });
}
