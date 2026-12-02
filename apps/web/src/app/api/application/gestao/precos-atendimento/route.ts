import { NextResponse } from 'next/server';
import { DEFAULT_ATTENDANCE_PRICES } from '@/lib/attendancePricing';
import { exigirGestaoComAutor } from '@/server/application/autorGestao';
import { precosConfigurados, salvarPrecosAtendimento } from '@/server/application/precosAtendimento';
import { falhaGestao } from '@/server/application/respostaGestao';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { sessao } = await exigirGestaoComAutor();
    const data = await precosConfigurados(sessao.organizationId) ?? DEFAULT_ATTENDANCE_PRICES;
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return falhaGestao(error, 'Erro ao consultar preços', 'Falha ao carregar os preços padrão.');
  }
}

export async function PUT(request: Request) {
  try {
    const { sessao, autor } = await exigirGestaoComAutor();
    const data = await salvarPrecosAtendimento(sessao.organizationId, await request.json().catch(() => null), autor);
    return NextResponse.json({ success: true, data });
  } catch (error) {
    return falhaGestao(error, 'Erro ao alterar preços', 'Falha ao salvar os preços padrão.');
  }
}
