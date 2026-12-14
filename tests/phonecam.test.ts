import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryHub, MemorySignal } from '../src/net/signal';
import { NO_DIRECT, PHONE_PROTOCOL, PhoneCamHost, PhoneCamSender, phoneCamUrl, phoneConstraints, phoneTopic } from '../src/net/PhoneCam';
import type { NetMsg } from '../src/net/protocol';
import { FakeNet, fakeCamera, fakeRtc, namedError, type FakePC } from './helpers/fakeRtc';

const CODE = 'ABCDE';

function setup() {
  const hub = new MemoryHub((fn, ms) => void setTimeout(fn, ms));
  hub.latencyMs = 30;
  const net = new FakeNet();
  const rtc = fakeRtc(net);
  const cam = fakeCamera();
  let r = 0;
  const rand = () => ((r = (r * 9301 + 49297) % 233280), r / 233280);
  const host = (extra = {}) => new PhoneCamHost(() => new MemorySignal(hub), { rtc, code: CODE, rand, ...extra });
  const phone = (extra = {}) => new PhoneCamSender(CODE, () => new MemorySignal(hub), { rtc, getUserMedia: cam.getUserMedia, rand, ...extra });
  /** Escuta o canal do código (para contar mensagens ou mandar uma falsa). */
  const spy = async () => {
    const s = new MemorySignal(hub);
    const got: NetMsg[] = [];
    s.onMessage((m) => got.push(m));
    await s.join(phoneTopic(CODE));
    return { s, got };
  };
  return { hub, net, rtc, cam, host, phone, spy };
}

describe('Câmera do celular pelo QR code', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('link do QR: mesmo site com ?celular=CÓDIGO (e o canal local nos testes)', () => {
    expect(phoneCamUrl('ABCDE', { origin: 'https://enio-123.github.io', pathname: '/Table-Tennis-Arena/', search: '' })).toBe('https://enio-123.github.io/Table-Tennis-Arena/?celular=ABCDE');
    expect(phoneCamUrl('ABCDE', { origin: 'http://localhost:5173', pathname: '/', search: '?sinal=local&x=1' })).toBe('http://localhost:5173/?celular=ABCDE&sinal=local');
  });

  it('o celular liga a câmera, chama o PC e o vídeo chega direto (com o que a câmera dele promete)', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    expect(pc.state).toBe('aguardando');
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    expect(pc.state).toBe('ao-vivo');
    expect(pc.stream).toBeTruthy();
    expect(cel.state).toBe('transmitindo');
    expect(pc.info).toEqual({ w: 1280, h: 720, fps: 30, facing: 'environment', label: 'camera 0, facing back' });
    // Pede 1280x720 e até 60 quadros (exigindo 24 primeiro), câmera de trás, trilha marcada como movimento.
    expect(t.cam.calls[0]).toEqual(phoneConstraints('environment')[0]);
    expect(t.cam.tracks[0].contentHint).toBe('motion');
    // Encoder liberado para 60 quadros e mantendo os quadros quando a rede aperta.
    const sender = t.net.all.find((p) => p.sent) as FakePC;
    expect(sender.params.encodings[0].maxFramerate).toBe(60);
    expect(sender.params.degradationPreference).toBe('maintain-framerate');
    expect(await cel.sending()).toEqual({ w: 1280, h: 720, fps: 30, limit: 'none' });
  });

  it('tanto faz quem abre primeiro: celular esperando conecta quando o PC abre', async () => {
    const t = setup();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(cel.state).toBe('aguardando-pc');
    const pc = t.host();
    await pc.open();
    await vi.advanceTimersByTimeAsync(600);
    expect(pc.state).toBe('ao-vivo');
    expect(cel.state).toBe('transmitindo');
  });

  it('celular desliga: o PC mostra o motivo; liga de novo e o vídeo volta sem mexer no PC', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    const first = pc.stream;
    cel.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(pc.state).toBe('caiu');
    expect(pc.error).toMatch(/desligou a câmera/);
    expect(t.cam.tracks[0].readyState).toBe('ended');
    const again = t.phone();
    await again.start();
    await vi.advanceTimersByTimeAsync(600);
    expect(pc.state).toBe('ao-vivo');
    expect(pc.stream).not.toBe(first);
  });

  it('Wi-Fi cai no meio: os dois percebem e voltam sozinhos', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    const states: string[] = [];
    pc.onChange(() => states.push(pc.state));
    t.net.cut();
    await vi.advanceTimersByTimeAsync(4300);
    expect(states).toContain('caiu');
    expect(cel.state === 'caiu' || cel.state === 'conectando' || cel.state === 'transmitindo').toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(pc.state).toBe('ao-vivo');
    expect(cel.state).toBe('transmitindo');
  });

  it('a página do PC recarregou: o celular passa sozinho para o PC novo', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    pc.close(false);
    const pc2 = t.host();
    await pc2.open();
    await vi.advanceTimersByTimeAsync(800);
    expect(pc2.state).toBe('ao-vivo');
    expect(cel.state).toBe('transmitindo');
  });

  it('o PC trocou para a webcam: o celular para, desliga a câmera e não fica chamando', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    const { got } = await t.spy();
    pc.close(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(cel.state).toBe('parado');
    expect(cel.error).toMatch(/parou de usar a câmera do celular/);
    expect(t.cam.tracks[0].readyState).toBe('ended');
    got.length = 0;
    await vi.advanceTimersByTimeAsync(20000);
    expect(got.length).toBe(0);
    // Tocar em "Ligar câmera" de novo liga a câmera e volta a chamar.
    await cel.start();
    expect(cel.state).toBe('aguardando-pc');
    expect(t.cam.tracks.length).toBe(2);
  });

  it('sem conexão direta (redes diferentes): avisa nos dois lados, sem fingir que está ligado', async () => {
    const t = setup();
    t.net.reachable = false;
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(16000);
    expect(pc.state).toBe('erro');
    expect(pc.error).toBe(NO_DIRECT);
    expect(cel.state).toBe('erro');
    expect(cel.error).toBe(NO_DIRECT);
    expect(pc.stream).toBeNull();
  });

  it('versão diferente do jogo no celular: o PC avisa para recarregar', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const { s } = await t.spy();
    s.send({ t: 'cam-hello', from: 'velho', role: 'celular', v: PHONE_PROTOCOL + 1 });
    await vi.advanceTimersByTimeAsync(100);
    expect(pc.state).toBe('erro');
    expect(pc.error).toMatch(/outra versão/);
  });

  it('segundo celular (ou outra aba) espera enquanto o primeiro está ao vivo e entra quando ele sai', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const a = t.phone();
    await a.start();
    await vi.advanceTimersByTimeAsync(600);
    const streamA = pc.stream;
    const b = t.phone();
    await b.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pc.state).toBe('ao-vivo');
    expect(pc.stream).toBe(streamA);
    expect(a.state).toBe('transmitindo');
    expect(b.state).toBe('aguardando-pc');
    a.close();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.state).toBe('ao-vivo');
    expect(pc.stream).not.toBe(streamA);
    expect(b.state).toBe('transmitindo');
  });

  it('sem PC por 10 minutos: o celular para de chamar e desliga a câmera (bateria)', async () => {
    const t = setup();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    expect(cel.state).toBe('aguardando-pc');
    await vi.advanceTimersByTimeAsync(70 * 1000);
    expect(cel.state).toBe('parado');
    expect(cel.error).toMatch(/10 minutos/);
    expect(t.cam.tracks[0].readyState).toBe('ended');
  });

  it('câmera sem modo de 24+ quadros: usa o pedido sem mínimo; permissão negada vira aviso claro', async () => {
    const t = setup();
    const slow = fakeCamera({ fail: (_c, i) => (i === 0 ? namedError('OverconstrainedError') : null) });
    const cel = t.phone({ getUserMedia: slow.getUserMedia });
    await cel.start();
    expect(slow.calls.length).toBe(2);
    expect((slow.calls[1].video as MediaTrackConstraints).frameRate).toEqual({ ideal: 60 });
    expect(cel.state).toBe('aguardando-pc');
    const denied = fakeCamera({ fail: () => namedError('NotAllowedError') });
    const cel2 = t.phone({ getUserMedia: denied.getUserMedia });
    await expect(cel2.start()).rejects.toThrow();
    expect(cel2.state).toBe('erro');
    expect(cel2.error).toMatch(/bloqueou a câmera/);
  });

  it('trocar para a câmera da frente não derruba a conexão; câmera que parou sozinha liga de novo', async () => {
    const t = setup();
    const pc = t.host();
    await pc.open();
    const cel = t.phone();
    await cel.start();
    await vi.advanceTimersByTimeAsync(600);
    const sender = t.net.all.find((p) => p.sent) as FakePC;
    await cel.switchCamera();
    await vi.advanceTimersByTimeAsync(200);
    expect(cel.facing).toBe('user');
    expect(sender.sent?.label).toMatch(/front/);
    expect(cel.state).toBe('transmitindo');
    expect(pc.info?.facing).toBe('user');
    // O celular desligou a câmera em segundo plano: ao voltar, liga de novo pela mesma conexão.
    t.cam.tracks[t.cam.tracks.length - 1].end();
    await cel.recoverCamera();
    expect(sender.sent?.readyState).toBe('live');
    expect(cel.state).toBe('transmitindo');
    expect(pc.state).toBe('ao-vivo');
  });
});
