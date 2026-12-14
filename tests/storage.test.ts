import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsStore, type KeyValueStore } from '../src/app/Settings';
import { MatchHistory, type MatchRecord } from '../src/analysis/History';
import type { MatchReport } from '../src/analysis/PerformanceAnalyzer';

function memoryStore(init: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

function report(hits: number, inTable: number): MatchReport {
  return { accuracy: { hits, inTable, pct: hits ? Math.round((inTable / hits) * 100) : 0 } } as MatchReport;
}

function record(id: string, date: string, result: MatchRecord['result'], kind: MatchRecord['kind'] = 'ia', hits = 10, inTable = 7): MatchRecord {
  return {
    id,
    date,
    kind,
    opponent: 'IA Avançado',
    control: 'mouse',
    assist: 'Mouse (assistido)',
    bestOf: 3,
    result,
    games: [{ near: 11, far: 8 }],
    gamesWon: { near: 1, far: 0 },
    durationSec: 300,
    report: report(hits, inTable),
  };
}

describe('Configurações salvas no navegador', () => {
  it('guarda, recarrega e ignora valores corrompidos ou de tipo errado', () => {
    const store = memoryStore();
    const s = new SettingsStore(store);
    expect(s.get()).toEqual(DEFAULT_SETTINGS);
    const seen: string[] = [];
    s.onChange((v) => seen.push(v.handedness));
    s.set('handedness', 'canhoto');
    expect(seen).toEqual(['canhoto']);
    expect(new SettingsStore(store).get().handedness).toBe('canhoto');
    const bad = memoryStore({ [Object.keys(store.data)[0]]: JSON.stringify({ handedness: 42, volumeMaster: 'alto' }) });
    expect(new SettingsStore(bad).get()).toEqual(DEFAULT_SETTINGS);
    const broken = memoryStore({ [Object.keys(store.data)[0]]: '{quebrado' });
    expect(new SettingsStore(broken).get()).toEqual(DEFAULT_SETTINGS);
  });

  it('1.4: "Manter 30 quadros" vem ligado mesmo para quem salvou as configurações na 1.3.1 (lá vinha desligado)', () => {
    const store = memoryStore();
    new SettingsStore(store).set('handedness', 'canhoto');
    const key = Object.keys(store.data)[0];
    // Configuração salva pela 1.3.1: tinha "keep30: false" (o padrão de lá).
    const old = memoryStore({ [key]: JSON.stringify({ ...JSON.parse(store.data[key]), keep30: false }) });
    const s = new SettingsStore(old).get();
    expect(s.keep30Auto).toBe(true);
    expect(s.handedness).toBe('canhoto');
    // Movimento da raquete padrão: Equilibrado.
    expect(s.cameraSmooth).toBe('equilibrado');
    expect('keep30' in s).toBe(false);
  });
});

describe('Histórico de partidas', () => {
  it('lista da mais nova para a mais velha e resume só números reais', () => {
    const store = memoryStore();
    const h = new MatchHistory(store);
    expect(h.summary()).toMatchObject({ matches: 0, wins: 0, winRate: 0, accuracy: 0, totalHits: 0 });
    h.add(record('a', '2026-12-10T10:00:00Z', 'derrota'));
    h.add(record('b', '2026-12-11T10:00:00Z', 'vitoria'));
    h.add(record('c', '2026-12-12T10:00:00Z', 'vitoria', 'online'));
    h.add(record('d', '2026-12-12T11:00:00Z', 'treino', 'maquina', 20, 10));
    expect(h.list().map((m) => m.id)).toEqual(['d', 'c', 'b', 'a']);
    const s = h.summary();
    expect(s).toMatchObject({ matches: 3, wins: 2, losses: 1, winRate: 67, streak: 2, trainings: 1, totalHits: 50 });
    expect(s.accuracy).toBe(Math.round((31 / 50) * 100));
    // Recarrega do armazenamento.
    expect(new MatchHistory(store).get('c')?.kind).toBe('online');
  });

  it('guarda no máximo 120 partidas e sobrevive a dados quebrados', () => {
    const store = memoryStore();
    const h = new MatchHistory(store);
    for (let i = 0; i < 130; i++) h.add(record(`m${i}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), 'vitoria'));
    expect(h.list().length).toBe(120);
    expect(h.get('m0')).toBeUndefined();
    expect(h.get('m129')).toBeDefined();
    const key = Object.keys(store.data)[0];
    expect(new MatchHistory(memoryStore({ [key]: 'não é json' })).list()).toEqual([]);
    h.clear();
    expect(new MatchHistory(store).list()).toEqual([]);
  });
});
