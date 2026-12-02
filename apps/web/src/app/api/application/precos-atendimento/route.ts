import { NextResponse } from 'next/server';
import { DEFAULT_ATTENDANCE_PRICES } from '@/lib/attendancePricing';
import { organizacaoPadrao } from '@/server/application/configuracaoGestao';
import { precosConfigurados } from '@/server/application/precosAtendimento';

export const dynamic = 'force-dynamic';

export async function GET() {
  const tabela = await precosConfigurados(organizacaoPadrao()) ?? DEFAULT_ATTENDANCE_PRICES;
  return NextResponse.json({ success: true, data: tabela }, { headers: { 'Cache-Control': 'no-store' } });
}
