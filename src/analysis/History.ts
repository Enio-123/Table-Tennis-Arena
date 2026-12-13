import { defaultStore, type KeyValueStore } from '../app/Settings';
import type { MatchReport } from './PerformanceAnalyzer';

export type MatchKind = 'ia' | 'online' | 'maquina' | 'saque' | 'rally';

export interface MatchRecord {
  id: string;
  date: string;
  kind: MatchKind;
  opponent: string;
  control: 'camera' | 'mouse';
  /** Câmera: 2D (lado e altura medidos, golpe guiado) ou 3D. Partidas antigas não têm. */
  cameraMode?: '2d' | '3d';
  assist: string;
  bestOf: number;
  result: 'vitoria' | 'derrota' | 'treino' | 'abandonada';
  games: { near: number; far: number }[];
  gamesWon: { near: number; far: number };
  durationSec: number;
  report: MatchReport;
  /** Partida online: resultado confirmado pelos dois lados pelo servidor. */
  confirmed?: boolean;
}

const KEY = 'tta.history.v1';
const MAX = 120;

/** Histórico salvo no próprio navegador (nenhum dado sai do computador). */
export class MatchHistory {
  private items: MatchRecord[] = [];

  constructor(private readonly store: KeyValueStore = defaultStore()) {
    try {
      const raw = store.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) this.items = parsed as MatchRecord[];
      }
    } catch {
      this.items = [];
    }
  }

  list(): MatchRecord[] {
    return [...this.items].sort((a, b) => b.date.localeCompare(a.date));
  }

  get(id: string): MatchRecord | undefined {
    return this.items.find((m) => m.id === id);
  }

  add(m: MatchRecord): void {
    this.items.push(m);
    if (this.items.length > MAX) this.items.splice(0, this.items.length - MAX);
    this.save();
  }

  clear(): void {
    this.items = [];
    this.save();
  }

  private save(): void {
    try {
      this.store.setItem(KEY, JSON.stringify(this.items));
    } catch {
      // Sem espaço: mantém só as 40 últimas.
      this.items = this.items.slice(-40);
      try {
        this.store.setItem(KEY, JSON.stringify(this.items));
      } catch {
        /* armazenamento indisponível */
      }
    }
  }

  /** Números reais do histórico para o painel do menu e as estatísticas. */
  summary() {
    const matches = this.items.filter((m) => m.kind === 'ia' || m.kind === 'online');
    const done = matches.filter((m) => m.result === 'vitoria' || m.result === 'derrota');
    const wins = done.filter((m) => m.result === 'vitoria').length;
    let streak = 0;
    for (const m of [...done].sort((a, b) => b.date.localeCompare(a.date))) {
      if (m.result === 'vitoria') streak++;
      else break;
    }
    const allHits = this.items.reduce((s, m) => s + m.report.accuracy.hits, 0);
    const allIn = this.items.reduce((s, m) => s + m.report.accuracy.inTable, 0);
    return {
      matches: done.length,
      wins,
      losses: done.length - wins,
      winRate: done.length ? Math.round((wins / done.length) * 100) : 0,
      streak,
      trainings: this.items.filter((m) => m.result === 'treino').length,
      accuracy: allHits ? Math.round((allIn / allHits) * 100) : 0,
      totalHits: allHits,
    };
  }
}

export function newMatchId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
