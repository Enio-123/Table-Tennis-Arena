import { other, type Player } from './Referee';

export interface MatchConfig {
  /** Melhor de 1, 3, 5 ou 7 games. */
  bestOf: number;
  pointsPerGame: number;
  firstServer: Player;
}

/** Placar oficial: game de 11 com 2 de vantagem, saque troca a cada 2 pontos (a cada ponto no 10 a 10). */
export class MatchScore {
  points: Record<Player, number> = { near: 0, far: 0 };
  games: Record<Player, number> = { near: 0, far: 0 };
  gameFirstServer: Player;
  readonly history: { game: number; near: number; far: number }[] = [];
  winner: Player | null = null;

  constructor(readonly cfg: MatchConfig) {
    this.gameFirstServer = cfg.firstServer;
  }

  get gameNumber(): number {
    return this.games.near + this.games.far + 1;
  }

  get server(): Player {
    const total = this.points.near + this.points.far;
    const target = this.cfg.pointsPerGame - 1;
    let changes: number;
    if (this.points.near >= target && this.points.far >= target) {
      // Depois de 10 a 10: troca a cada ponto.
      const base = Math.floor((target * 2) / 2);
      changes = base + (total - target * 2);
    } else {
      changes = Math.floor(total / 2);
    }
    return changes % 2 === 0 ? this.gameFirstServer : other(this.gameFirstServer);
  }

  get gameOver(): boolean {
    const a = this.points.near, b = this.points.far;
    return Math.max(a, b) >= this.cfg.pointsPerGame && Math.abs(a - b) >= 2;
  }

  /** Marca o ponto. Retorna 'game' ou 'match' quando um deles termina. */
  award(p: Player): 'point' | 'game' | 'match' {
    if (this.winner) return 'match';
    this.points[p]++;
    if (!this.gameOver) return 'point';
    this.games[p]++;
    this.history.push({ game: this.gameNumber - 1, near: this.points.near, far: this.points.far });
    if (this.games[p] > this.cfg.bestOf / 2) {
      this.winner = p;
      return 'match';
    }
    this.points = { near: 0, far: 0 };
    // Quem recebeu primeiro no game anterior saca primeiro no próximo.
    this.gameFirstServer = other(this.gameFirstServer);
    return 'game';
  }
}
