import { describe, expect, it } from 'vitest';
import {
  normalizarPublicoAlvo,
  publicoAlvoCompativel,
  publicosCompativeisComSolicitacao,
} from './viverMaisAudience';

describe('compatibilidade de públicos da Viver Mais', () => {
  it('traduz os rótulos públicos da vitrine para o cadastro profissional', () => {
    expect(publicosCompativeisComSolicitacao('Individual')).toEqual([]);
    expect(publicosCompativeisComSolicitacao('Mulher adulta')).toEqual(['mulher']);
    expect(publicosCompativeisComSolicitacao('Homem adulto')).toEqual(['homem']);
    expect(publicosCompativeisComSolicitacao('Pessoa idosa')).toEqual(['idoso']);
    expect(publicosCompativeisComSolicitacao('Infantil')).toEqual(['crianca']);
    expect(publicosCompativeisComSolicitacao('Casal')).toEqual(['casal']);
    expect(publicosCompativeisComSolicitacao('Outro: gestante')).toEqual(['outro']);
  });

  it('normaliza acentos, gênero e plural dos rótulos cadastrados', () => {
    expect(normalizarPublicoAlvo(' Crianças ')).toBe('crianca');
    expect(normalizarPublicoAlvo('Homens')).toBe('homem');
    expect(normalizarPublicoAlvo('Mulheres')).toBe('mulher');
    expect(normalizarPublicoAlvo('Idosas')).toBe('idoso');
    expect(normalizarPublicoAlvo('Famílias')).toBe('familia');
  });

  it('aceita somente públicos profissionais compatíveis com a solicitação', () => {
    expect(publicoAlvoCompativel(['Criança', 'Homens'], 'Mulher adulta')).toBe(false);
    expect(publicoAlvoCompativel(['Criança', 'Homens'], 'Homem adulto')).toBe(true);
    expect(publicoAlvoCompativel(['Criança', 'Homens'], 'Criança')).toBe(true);
    expect(publicoAlvoCompativel(['Mulheres'], 'Homem adulto')).toBe(false);
    expect(publicoAlvoCompativel(['Mulheres'], 'Mulher adulta')).toBe(true);
    expect(publicoAlvoCompativel(['Idoso'], 'Pessoa idosa')).toBe(true);
    expect(publicoAlvoCompativel(['Criança', 'Homens'], 'Individual')).toBe(false);
    expect(publicoAlvoCompativel(['Criança'], 'Infantil')).toBe(true);
    expect(publicoAlvoCompativel(['Casais'], 'Individual')).toBe(false);
    expect(publicoAlvoCompativel(['Família'], 'Individual')).toBe(false);
    expect(publicoAlvoCompativel(['Adolescente'], 'Individual')).toBe(false);
  });

  it('exige público declarado pelo profissional quando o pedido indica quem será atendido', () => {
    expect(publicoAlvoCompativel(undefined, 'Mulher adulta')).toBe(false);
    expect(publicoAlvoCompativel([], 'Infantil')).toBe(false);
    expect(publicoAlvoCompativel(['Casais'], undefined)).toBe(true);
    expect(publicoAlvoCompativel(['Casais'], '')).toBe(true);
  });
});
