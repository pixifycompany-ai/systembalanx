import { describe, expect, it } from 'vitest';
import { agora, definirFusoPorUF, hojeISO } from './fuso';

describe('fuso da empresa', () => {
  it('21h30 em Cuiabá ainda é o mesmo dia (UTC já é amanhã)', () => {
    definirFusoPorUF('MT');
    const instante = new Date('2026-12-02T01:30:00Z'); // 21h30 em Cuiabá (UTC-4)
    const fmt = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/Cuiaba' });
    expect(fmt(instante)).toBe('2026-12-01');
    expect(instante.toISOString().slice(0, 10)).toBe('2026-12-02'); // o erro que existia
  });
  it('hojeISO e agora seguem o fuso do estado', () => {
    definirFusoPorUF('AC');
    expect(hojeISO()).toBe(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Rio_Branco' }));
    expect(agora().getHours()).toBe(Number(new Date().toLocaleString('en-GB', { timeZone: 'America/Rio_Branco', hour: '2-digit', hourCycle: 'h23' })));
  });
  it('sem estado usa o fuso do aparelho', () => {
    definirFusoPorUF(null);
    expect(hojeISO()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
