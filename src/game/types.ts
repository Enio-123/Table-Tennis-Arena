import type * as THREE from 'three';
import type { BallState, PaddleBody } from '../physics/PhysicsEngine';
import type { PaddlePose } from '../ai/StrokeAnimator';
import type { SpinKind, Zone } from '../ai/PlayerModel';
import type { Player } from './Referee';

export type GameState = 'idle' | 'serve-wait' | 'toss' | 'rally' | 'point' | 'game-over' | 'match-over';

export type StrokeLabel = SpinKind | 'serve';

/**
 * Toque "programado": quem controla a raquete garante que a lâmina está de fato
 * na bola (validação espacial) e informa a velocidade de saída. Usado pela IA,
 * pelos robôs de teste e pelo modo mouse (golpe assistido, sempre identificado).
 */
export interface ScriptedHit {
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
  point: THREE.Vector3;
  face: 'red' | 'black';
  kind: StrokeLabel;
  spinKind: SpinKind;
  zone?: Zone;
  offCenter: number;
  /**
   * Toque detectado pelo rastreamento real (câmera ou rede): a resposta veio
   * do modelo de impulso com a pose medida da raquete, não de um alvo escolhido.
   */
  tracked?: boolean;
  /** Assistência aplicada depois do impulso (0..1). */
  assist?: number;
}

export interface DriverContext {
  ball: BallState;
  ballInPlay: boolean;
  state: GameState;
  /** Este lado está sacando e a bola já foi lançada. */
  serving: boolean;
  /** Este lado precisa devolver a próxima bola. */
  receiving: boolean;
  time: number;
  /** Tempo do último toque do adversário (para tempo de reação). */
  opponentHitTime: number;
  opponentHitWasServe: boolean;
}

/** Qualquer coisa que move uma raquete: câmera, mouse, IA espelhada ou rede. */
export interface PaddleDriver {
  readonly kind: 'mouse' | 'camera' | 'bot' | 'remote';
  /** Assistência de contato (0 = física pura, 1 = devolução ideal). */
  assist: number;
  /** Atualiza o corpo físico para o passo [t, t+dt]; pode devolver um toque programado. */
  step(body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null;
  /** Pose para desenhar no instante t (pode ser interpolada). */
  renderPose(t: number): PaddlePose | null;
  /** Pedido de lançamento do saque: velocidade inicial da bola, ou null. */
  takeTossRequest(ctx: DriverContext): THREE.Vector3 | null;
  /** Onde a bola fica parada antes do lançamento. */
  holdPosition(t: number): THREE.Vector3;
  /** Avisos do jogo: novo ponto (com o tempo de jogo) e toque do adversário. */
  onPointStart?(server: Player, time: number): void;
  onOpponentHit?(ball: BallState, time: number, isServe: boolean): void;
  /** Posição do corpo do jogador (x, z), quando conhecida. */
  bodyPosition?(): { x: number; z: number } | null;
}

export interface HitInfo {
  side: Player;
  kind: StrokeLabel | null;
  spinKind: SpinKind | null;
  speed: number;
  spin: number;
  point: THREE.Vector3;
  face: 'red' | 'black';
  scripted: boolean;
  /** 0..1 de assistência aplicada à devolução. */
  assist: number;
  time: number;
  serve: boolean;
  outVelocity: THREE.Vector3;
  outSpin: THREE.Vector3;
}

export interface ScoreSnapshot {
  points: Record<Player, number>;
  games: Record<Player, number>;
  server: Player;
  gameNumber: number;
  bestOf: number;
}

export interface GameEvents extends Record<string, unknown> {
  'game:state': { state: GameState };
  'game:pointStart': { server: Player; score: ScoreSnapshot };
  'game:toss': { side: Player; time: number };
  'game:hit': HitInfo;
  'game:bounce': { side: Player; point: THREE.Vector3; speed: number; time: number };
  'game:net': { point: THREE.Vector3; cord: boolean; speed: number; time: number };
  'game:floor': { point: THREE.Vector3; speed: number; time: number };
  'game:point': { winner: Player; reason: string; score: ScoreSnapshot; rallyHits: number; time: number };
  'game:let': { reason: string };
  'game:game': { winner: Player; score: ScoreSnapshot };
  'game:match': { winner: Player; score: ScoreSnapshot; history: { game: number; near: number; far: number }[] };
  'game:training': { returns: number; inTable: number; total: number; last: string };
}
