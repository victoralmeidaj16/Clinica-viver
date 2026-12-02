export const ATTENDANCE_PRICES_CENTS = {
  individual: { social: 7_500, particular: 13_000 },
  casal: { social: 15_000, particular: 26_000 },
  familia: { social: 15_000, particular: 23_000 },
  avaliacao: { social: 10_000, particular: 15_000 },
} as const;

export const ATTENDANCE_PRICE_ROWS = [
  { key: 'PSICOTERAPIA', label: 'Psicoterapia individual', category: 'individual' },
  { key: 'PSICOTERAPIA_CASAL', label: 'Psicoterapia de casal', category: 'casal' },
  { key: 'AVALIACAO', label: 'Avaliação psicológica e neuropsicológica', category: 'avaliacao' },
  { key: 'ORIENTACAO_PROFISSIONAL', label: 'Orientação vocacional e profissional', category: 'individual' },
  { key: 'ORIENTACAO_PARENTAL', label: 'Orientação parental individual', category: 'individual' },
  { key: 'ORIENTACAO_PARENTAL_FAMILIA', label: 'Orientação parental em família', category: 'familia' },
] as const;

export type AttendancePriceKey = typeof ATTENDANCE_PRICE_ROWS[number]['key'];
export type AttendancePrices = Record<AttendancePriceKey, { social: number; particular: number }>;

export const DEFAULT_ATTENDANCE_PRICES = Object.fromEntries(ATTENDANCE_PRICE_ROWS.map(
  ({ key, category }) => [key, ATTENDANCE_PRICES_CENTS[category]],
)) as AttendancePrices;

export function parseAttendancePrices(value: unknown): AttendancePrices | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Partial<AttendancePrices>;
  const validAmount = (amount: unknown) => typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0 && amount <= 100_000_000;
  const rows = ATTENDANCE_PRICE_ROWS.map(({ key }) => {
    const row = input[key];
    return row && validAmount(row.social) && validAmount(row.particular)
      ? [key, { social: row.social, particular: row.particular }]
      : undefined;
  });
  return rows.every(Boolean) ? Object.fromEntries(rows as NonNullable<typeof rows[number]>[]) as AttendancePrices : undefined;
}

export function resolveAttendancePricing(service: string, modality?: string, prices = DEFAULT_ATTENDANCE_PRICES) {
  const normalizedModality = modality?.trim().toUpperCase() ?? '';
  const normalizedService = service.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const category = normalizedModality.startsWith('FAMILIA_') ? 'familia'
    : normalizedModality.startsWith('CASAL_') || normalizedService.includes('casal') ? 'casal'
      : normalizedService.includes('avaliacao') ? 'avaliacao' : 'individual';
  const particular = ['PARTICULAR', 'CASAL_PARTICULAR', 'FAMILIA_PARTICULAR'].includes(normalizedModality);
  const key: AttendancePriceKey = category === 'familia' ? 'ORIENTACAO_PARENTAL_FAMILIA'
    : category === 'casal' ? 'PSICOTERAPIA_CASAL'
      : category === 'avaliacao' ? 'AVALIACAO'
        : normalizedService.includes('parental') ? 'ORIENTACAO_PARENTAL'
          : /vocacional|profissional/.test(normalizedService) ? 'ORIENTACAO_PROFISSIONAL' : 'PSICOTERAPIA';
  const amountCents = prices[key][particular ? 'particular' : 'social'];
  return {
    category,
    amountCents,
    modalidadeRotulo: particular ? 'Particular' : 'Acessível',
    valor: `R$ ${(amountCents / 100).toFixed(2).replace('.', ',')}`,
  };
}

export function attendancePriceLabel(service: string, modality: string, prices?: AttendancePrices): string {
  return resolveAttendancePricing(service, modality, prices).valor;
}
