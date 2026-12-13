import type { EventBus } from '../core/EventBus';
import type { GameEvents, HitInfo, StrokeLabel } from '../game/types';
import type { Player } from '../game/Referee';

export type MetricSource = 'medido' | 'estimado' | 'assistido';

/** Amostra de rastreamento de um quadro da câmera (só no modo câmera). */
export interface TrackingSample {
  t: number;
  body: boolean;
  paddle: boolean;
  confidence: number;
  latencyMs: number;
  fps: number;
}

export interface StrokeSample {
  label: StrokeLabel;
  confidence: number;
  swingSpeed: number;
  source: MetricSource;
}

export interface MatchReport {
  points: { played: number; won: number; lost: number };
  rally: { avgHits: number; maxHits: number };
  strokes: Partial<Record<StrokeLabel, number>>;
  strokeSource: MetricSource;
  ballSpeed: { avg: number; max: number };
  spinRpm: { avg: number; max: number };
  accuracy: { hits: number; inTable: number; pct: number };
  serves: { total: number; faults: number };
  lostBy: Record<string, number>;
  wonBy: Record<string, number>;
  reaction: { avgMs: number; samples: number };
  placement: { left: number; middle: number; right: number; short: number; long: number };
  assistedHits: number;
  physicalHits: number;
  tracking: null | {
    paddlePct: number;
    bodyPct: number;
    avgConfidence: number;
    avgLatencyMs: number;
    avgFps: number;
    lostEvents: number;
    frames: number;
  };
  motion: null | { classified: number; avgConfidence: number; avgSwing: number; maxSwing: number };
  sources: Record<string, MetricSource>;
}

const RPM = 60 / (2 * Math.PI);

/**
 * Junta o que aconteceu de verdade na partida (eventos do motor de jogo e
 * amostras do rastreamento) e monta o relatório. Cada métrica diz se foi
 * medida (câmera, mouse, placar) ou estimada (física a partir do toque).
 */
export class PerformanceAnalyzer {
  private hits: HitInfo[] = [];
  private rallyLengths: number[] = [];
  private pointsWon = 0;
  private pointsLost = 0;
  private lostBy: Record<string, number> = {};
  private wonBy: Record<string, number> = {};
  private servesTotal = 0;
  private serveFaults = 0;
  private placement = { left: 0, middle: 0, right: 0, short: 0, long: 0 };
  private inTable = 0;
  private awaitingLanding = false;
  private lastOpponentHit = -1;
  private reactionSamples: number[] = [];
  private waitingReaction = false;
  private tracking: TrackingSample[] = [];
  private lostEvents = 0;
  private lastPaddleSeen = true;
  private strokes: StrokeSample[] = [];
  private unsub: (() => void)[] = [];

  constructor(private readonly me: Player = 'near', private readonly control: 'camera' | 'mouse' | 'bot' = 'mouse') {}

  attach(bus: EventBus<GameEvents>): void {
    this.unsub.push(
      bus.on('game:hit', (h) => this.onHit(h)),
      bus.on('game:bounce', (b) => this.onBounce(b.side, b.point.x, b.point.z)),
      bus.on('game:point', (p) => this.onPoint(p.winner, p.reason, p.rallyHits)),
    );
  }

  detach(): void {
    for (const u of this.unsub) u();
    this.unsub = [];
  }

  private onHit(h: HitInfo): void {
    if (h.side !== this.me) {
      this.lastOpponentHit = h.time;
      this.waitingReaction = true;
      this.awaitingLanding = false;
      return;
    }
    this.hits.push(h);
    if (h.serve) this.servesTotal++;
    this.awaitingLanding = true;
  }

  private onBounce(side: Player, x: number, z: number): void {
    if (!this.awaitingLanding) return;
    const last = this.hits[this.hits.length - 1];
    if (!last) return;
    // No saque o primeiro quique é do próprio lado; conta o seguinte.
    if (side === this.me) {
      if (!last.serve) this.awaitingLanding = false;
      return;
    }
    this.awaitingLanding = false;
    this.inTable++;
    // Coordenadas do ponto de vista de quem bate (lado near olha para -z).
    const lx = this.me === 'near' ? x : -x;
    const lz = Math.abs(z);
    if (lx < -0.25) this.placement.left++;
    else if (lx > 0.25) this.placement.right++;
    else this.placement.middle++;
    if (lz < 0.7) this.placement.short++;
    else this.placement.long++;
  }

  private onPoint(winner: Player, reason: string, rallyHits: number): void {
    this.awaitingLanding = false;
    this.waitingReaction = false;
    this.rallyLengths.push(rallyHits);
    if (winner === this.me) {
      this.pointsWon++;
      this.wonBy[reason] = (this.wonBy[reason] ?? 0) + 1;
    } else {
      this.pointsLost++;
      this.lostBy[reason] = (this.lostBy[reason] ?? 0) + 1;
      if (reason.startsWith('Saque')) this.serveFaults++;
    }
  }

  /** Movimento real da raquete (câmera ou mouse): mede o tempo de reação. */
  onPaddleMotion(t: number, speed: number): void {
    if (!this.waitingReaction || this.lastOpponentHit < 0) return;
    const dt = t - this.lastOpponentHit;
    if (dt > 1.2) {
      this.waitingReaction = false;
      return;
    }
    if (speed > 0.6 && dt >= 0.08) {
      this.reactionSamples.push(dt * 1000);
      this.waitingReaction = false;
    }
  }

  onTracking(s: TrackingSample): void {
    this.tracking.push(s);
    if (this.tracking.length > 20000) this.tracking.splice(0, 5000);
    if (this.lastPaddleSeen && !s.paddle) this.lostEvents++;
    this.lastPaddleSeen = s.paddle;
  }

  onStroke(s: StrokeSample): void {
    this.strokes.push(s);
  }

  report(): MatchReport {
    const mine = this.hits;
    const outSpeeds = mine.map((h) => h.speed);
    const spins = mine.map((h) => h.spin * RPM);
    const strokes: Partial<Record<StrokeLabel, number>> = {};
    let strokeSource: MetricSource = this.control === 'camera' ? 'medido' : 'assistido';
    if (this.strokes.length) {
      for (const s of this.strokes) strokes[s.label] = (strokes[s.label] ?? 0) + 1;
    } else {
      for (const h of mine) if (h.kind) strokes[h.kind] = (strokes[h.kind] ?? 0) + 1;
      if (this.control === 'camera') strokeSource = 'estimado';
    }
    const assisted = mine.filter((h) => h.scripted || h.assist > 0).length;
    const tr = this.tracking;
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const rallies = this.rallyLengths;
    return {
      points: { played: this.pointsWon + this.pointsLost, won: this.pointsWon, lost: this.pointsLost },
      rally: { avgHits: round(avg(rallies), 1), maxHits: rallies.length ? Math.max(...rallies) : 0 },
      strokes,
      strokeSource,
      ballSpeed: { avg: round(avg(outSpeeds), 1), max: round(outSpeeds.length ? Math.max(...outSpeeds) : 0, 1) },
      spinRpm: { avg: Math.round(avg(spins)), max: Math.round(spins.length ? Math.max(...spins) : 0) },
      accuracy: { hits: mine.length, inTable: this.inTable, pct: mine.length ? Math.round((this.inTable / mine.length) * 100) : 0 },
      serves: { total: this.servesTotal, faults: this.serveFaults },
      lostBy: { ...this.lostBy },
      wonBy: { ...this.wonBy },
      reaction: { avgMs: Math.round(avg(this.reactionSamples)), samples: this.reactionSamples.length },
      placement: { ...this.placement },
      assistedHits: assisted,
      physicalHits: mine.length - assisted,
      tracking: tr.length
        ? {
            paddlePct: Math.round((tr.filter((s) => s.paddle).length / tr.length) * 100),
            bodyPct: Math.round((tr.filter((s) => s.body).length / tr.length) * 100),
            avgConfidence: round(avg(tr.map((s) => s.confidence)), 2),
            avgLatencyMs: Math.round(avg(tr.map((s) => s.latencyMs))),
            avgFps: round(avg(tr.map((s) => s.fps)), 1),
            lostEvents: this.lostEvents,
            frames: tr.length,
          }
        : null,
      motion: this.strokes.length
        ? {
            classified: this.strokes.length,
            avgConfidence: round(avg(this.strokes.map((s) => s.confidence)), 2),
            avgSwing: round(avg(this.strokes.map((s) => s.swingSpeed)), 1),
            maxSwing: round(Math.max(...this.strokes.map((s) => s.swingSpeed)), 1),
          }
        : null,
      sources: {
        placar: 'medido',
        golpes: strokeSource,
        velocidade: 'estimado',
        efeito: 'estimado',
        precisao: 'medido',
        reacao: this.control === 'bot' ? 'estimado' : 'medido',
        rastreamento: 'medido',
      },
    };
  }
}

function round(v: number, d: number): number {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
