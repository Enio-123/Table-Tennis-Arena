import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryHub, MemorySignal } from '../src/net/signal';
import { Room } from '../src/net/Room';
import { isValidCode, makeRoomCode, normalizeCode, resultHash } from '../src/net/protocol';
import { ClockSync } from '../src/net/PeerLink';

const opts = { rtc: null } as const;

describe('Salas privadas por código', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('código: 5 caracteres sem letras confusas', () => {
    for (let i = 0; i < 200; i++) {
      const c = makeRoomCode();
      expect(isValidCode(c)).toBe(true);
      expect(c).not.toMatch(/[OI01]/);
    }
    expect(normalizeCode(' ab-cd e ')).toBe('ABCDE');
    expect(isValidCode('ABCD')).toBe(false);
    expect(isValidCode('ABCD0')).toBe(false);
  });

  it('anfitrião cria, convidado entra pelo código, os dois ficam prontos e a partida começa', async () => {
    const hub = new MemoryHub((fn, ms) => void setTimeout(fn, ms));
    hub.latencyMs = 40;
    const host = await Room.create(new MemorySignal(hub), 'Enio', opts);
    expect(host.phase).toBe('aguardando');
    const guest = await Room.join(new MemorySignal(hub), host.code, 'Amigo', opts);
    await vi.advanceTimersByTimeAsync(500);
    expect(host.peer?.name).toBe('Amigo');
    expect(guest.peer?.name).toBe('Enio');
    expect(host.phase).toBe('pronto');
    expect(guest.phase).toBe('pronto');
    expect(host.linkMode).toBe('servidor');
    // Relógio sincronizado pelo ping (mesmo relógio falso: offset ~ 0, ida e volta ~ 80 ms).
    await vi.advanceTimersByTimeAsync(3000);
    expect(Math.abs(host.link!.offset)).toBeLessThan(0.01);
    expect(host.link!.rtt).toBeGreaterThan(0.06);
    let got: { bestOf: number; hostServes: boolean } | null = null;
    guest.onStart((s) => (got = s));
    const info = host.start(3, 'eu');
    expect(info?.hostServes).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(got).toEqual({ match: info!.match, bestOf: 3, hostServes: true });
    host.leave();
    await vi.advanceTimersByTimeAsync(200);
    expect(guest.phase).toBe('erro');
    expect(guest.error).toMatch(/fechou a sala/);
  });

  it('terceiro jogador recebe sala cheia; código errado avisa que não achou a sala', async () => {
    const hub = new MemoryHub((fn, ms) => void setTimeout(fn, ms));
    const host = await Room.create(new MemorySignal(hub), 'A', opts);
    await Room.join(new MemorySignal(hub), host.code, 'B', opts);
    await vi.advanceTimersByTimeAsync(300);
    const third = await Room.join(new MemorySignal(hub), host.code, 'C', opts);
    await vi.advanceTimersByTimeAsync(300);
    expect(third.phase).toBe('erro');
    expect(third.error).toMatch(/dois jogadores/);
    const lost = await Room.join(new MemorySignal(hub), 'ZZZZZ', 'D', { ...opts, joinTimeoutMs: 3000 });
    await vi.advanceTimersByTimeAsync(4500);
    expect(lost.phase).toBe('erro');
    expect(lost.error).toMatch(/não encontrada/);
  });

  it('queda: sem resposta por 6 s a sala avisa', async () => {
    const hub = new MemoryHub((fn, ms) => void setTimeout(fn, ms));
    const host = await Room.create(new MemorySignal(hub), 'A', opts);
    await Room.join(new MemorySignal(hub), host.code, 'B', opts);
    await vi.advanceTimersByTimeAsync(300);
    expect(host.phase).toBe('pronto');
    hub.loss = 1; // a rede some
    await vi.advanceTimersByTimeAsync(8000);
    expect(host.phase).toBe('caiu');
  });

  it('relógio: offset pela amostra de menor atraso', () => {
    const c = new ClockSync();
    // Outro relógio está 100 s à frente; atrasos de ida variados.
    c.add(10, 110 + 0.05, 10.2); // ida 50 ms, volta 150 ms (assimétrico)
    c.add(20, 120 + 0.02, 20.04); // 20 ms para cada lado
    expect(c.offset).toBeCloseTo(100, 2);
    expect(c.rtt).toBeGreaterThan(0.03);
  });

  it('resumo do placar é igual visto dos dois lados', () => {
    const host = resultHash('m1', [{ near: 11, far: 7 }, { near: 9, far: 11 }], 'host');
    const guest = resultHash('m1', [{ near: 7, far: 11 }, { near: 11, far: 9 }], 'guest');
    expect(host).toBe(guest);
    expect(resultHash('m1', [{ near: 11, far: 8 }], 'host')).not.toBe(resultHash('m1', [{ near: 11, far: 7 }], 'host'));
  });
});
