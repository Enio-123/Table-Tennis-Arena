/**
 * O que a IA aprende sobre o jogador, de verdade, a partir dos pontos jogados:
 * em quais zonas e contra quais efeitos ele erra mais, e para onde ele costuma
 * devolver a bola. Fica salvo no navegador e continua de uma partida para outra.
 */
export type Zone = 'fh-curta' | 'fh-longa' | 'meio-curta' | 'meio-longa' | 'bh-curta' | 'bh-longa';
export type SpinKind = 'topspin' | 'backspin' | 'flat' | 'sidespin' | 'smash' | 'block';
export const ZONES: Zone[] = ['fh-curta', 'fh-longa', 'meio-curta', 'meio-longa', 'bh-curta', 'bh-longa'];

interface Stat {
  tries: number;
  errors: number;
}

export interface PlayerModelData {
  version: 1;
  zones: Record<string, Stat>;
  spins: Record<string, Stat>;
  /** Para onde o jogador devolve: -1 = lado esquerdo da IA, 0 = meio, 1 = direito. */
  returns: { left: number; mid: number; right: number };
  shotsByType: Record<string, Stat>;
}

const KEY = 'tta.playerModel.v1';

export class PlayerModel {
  data: PlayerModelData;

  constructor(data?: PlayerModelData) {
    this.data = data ?? PlayerModel.empty();
  }

  static empty(): PlayerModelData {
    return { version: 1, zones: {}, spins: {}, returns: { left: 1, mid: 1, right: 1 }, shotsByType: {} };
  }

  static load(): PlayerModel {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const d = JSON.parse(raw) as PlayerModelData;
        if (d.version === 1) return new PlayerModel(d);
      }
    } catch {
      /* sem armazenamento */
    }
    return new PlayerModel();
  }

  save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {
      /* sem armazenamento */
    }
  }

  private bump(map: Record<string, Stat>, key: string, error: boolean): void {
    const s = (map[key] ??= { tries: 0, errors: 0 });
    s.tries++;
    if (error) s.errors++;
  }

  /** A IA mandou uma bola na zona Z com efeito S; o jogador errou ou devolveu. */
  recordPlayerResponse(zone: Zone, spin: SpinKind, playerErred: boolean): void {
    this.bump(this.data.zones, zone, playerErred);
    this.bump(this.data.spins, spin, playerErred);
  }

  /** O golpe da IA (tipo) resultou em ponto dela ou não. */
  recordAiShot(type: string, aiWonPoint: boolean): void {
    this.bump(this.data.shotsByType, type, !aiWonPoint);
  }

  recordReturnSide(xFromAiView: number): void {
    const r = this.data.returns;
    if (xFromAiView < -0.25) r.left++;
    else if (xFromAiView > 0.25) r.right++;
    else r.mid++;
  }

  /** Taxa de erro suavizada (média a priori de 25% com peso 4). */
  errorRate(kind: 'zones' | 'spins', key: string): number {
    const s = this.data[kind][key];
    const prior = 0.25, w = 4;
    if (!s) return prior;
    return (s.errors + prior * w) / (s.tries + w);
  }

  /** Lado provável da próxima devolução (-1..1), para a IA se antecipar. */
  expectedReturnBias(): number {
    const r = this.data.returns;
    const total = r.left + r.mid + r.right;
    return (r.right - r.left) / total;
  }

  /** Sucesso de um tipo de golpe da IA (para preferir o que funciona). */
  aiShotSuccess(type: string): number {
    const s = this.data.shotsByType[type];
    if (!s) return 0.5;
    return (s.tries - s.errors + 1) / (s.tries + 2);
  }
}
