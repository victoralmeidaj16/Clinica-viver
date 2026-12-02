import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
const mocks = vi.hoisted(() => ({ refund: vi.fn(async () => 'processed'), reconcile: vi.fn<(input: Record<string, unknown>) => Promise<string>>(async () => 'unknown') }));
vi.mock('@/server/payments/paymentLinkRepository', () => ({ reconcileAsaasPayment: mocks.reconcile }));
vi.mock('@/server/persistence/mysql/convenioRepository', () => ({ reconcileConvenioInvoicePayment: async () => 'unknown', reconcileConvenioInvoiceRefund: mocks.refund }));
import { POST } from './route';

describe('webhook de boleto empresarial', () => {
  it('solicita nova entrega se a fatura ainda não tem o boleto vinculado', async () => {
    const previous = process.env.ASAAS_WEBHOOK_TOKEN;
    process.env.ASAAS_WEBHOOK_TOKEN = 'token-ficticio';
    try {
      const response = await POST(new Request('http://localhost', {
        method: 'POST', headers: { 'asaas-access-token': 'token-ficticio' },
        body: JSON.stringify({ id: 'evt', event: 'PAYMENT_RECEIVED', payment: { id: 'pay', value: 100, externalReference: 'VMPJ-fatura-1' } }),
      }));
      expect(response.status).toBe(503);
    } finally {
      if (previous === undefined) delete process.env.ASAAS_WEBHOOK_TOKEN;
      else process.env.ASAAS_WEBHOOK_TOKEN = previous;
    }
  });

  it('considera somente estornos concluídos e encaminha o total', async () => {
    const previous = process.env.ASAAS_WEBHOOK_TOKEN;
    process.env.ASAAS_WEBHOOK_TOKEN = 'token-ficticio';
    try {
      const response = await POST(new Request('http://localhost', {
        method: 'POST', headers: { 'asaas-access-token': 'token-ficticio' },
        body: JSON.stringify({ id: 'evt', event: 'PAYMENT_PARTIALLY_REFUNDED', payment: {
          id: 'pay', refunds: [{ status: 'DONE', value: 10 }, { status: 'PENDING', value: 5 }],
        } }),
      }));
      expect(response.status).toBe(200);
      expect(mocks.refund).toHaveBeenCalledWith(expect.objectContaining({ refundCents: 1000, paymentId: 'pay' }));
    } finally {
      if (previous === undefined) delete process.env.ASAAS_WEBHOOK_TOKEN;
      else process.env.ASAAS_WEBHOOK_TOKEN = previous;
    }
  });
});

describe('webhook de pagamento com taxa do provedor (§ 9.04)', () => {
  const enviar = async (payment: Record<string, unknown>) => {
    const previous = process.env.ASAAS_WEBHOOK_TOKEN;
    process.env.ASAAS_WEBHOOK_TOKEN = 'token-ficticio';
    try {
      return await POST(new Request('http://localhost', {
        method: 'POST', headers: { 'asaas-access-token': 'token-ficticio' },
        body: JSON.stringify({ id: 'evt', event: 'PAYMENT_RECEIVED', payment: { id: 'pay', billingType: 'CREDIT_CARD', ...payment } }),
      }));
    } finally {
      if (previous === undefined) delete process.env.ASAAS_WEBHOOK_TOKEN;
      else process.env.ASAAS_WEBHOOK_TOKEN = previous;
    }
  };

  it('repassa o valor líquido em centavos para a conciliação registrar a taxa', async () => {
    mocks.reconcile.mockClear();
    await enviar({ value: 130, netValue: 125.51 });
    expect(mocks.reconcile).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 13000, netCents: 12551 }));
  });

  it('não informa líquido quando o Asaas não envia ou envia valor inválido', async () => {
    mocks.reconcile.mockClear();
    await enviar({ value: 130 });
    await enviar({ value: 130, netValue: 'abc' });
    for (const [input] of mocks.reconcile.mock.calls) expect(input).not.toHaveProperty('netCents');
  });
});
