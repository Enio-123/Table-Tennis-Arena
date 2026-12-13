import * as THREE from 'three';
import type { SpinKind } from '../ai/PlayerModel';
import type { StrokeLabel } from '../game/types';

/** Versão do protocolo: jogadores com versões diferentes não entram na mesma sala. */
export const PROTOCOL_VERSION = 1;

/** Letras sem confusão (sem O, 0, I, 1). */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 5;

export function makeRoomCode(rand: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)];
  return s;
}

/** Normaliza o que o jogador digitou (maiúsculas, sem espaços ou traços). */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
}

export function isValidCode(code: string): boolean {
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

export function makeId(rand: () => number = Math.random): string {
  return Math.floor(rand() * 2 ** 32).toString(36) + Math.floor(rand() * 2 ** 32).toString(36);
}

export type V3 = [number, number, number];

/** Cada lado manda tudo no próprio referencial (ele é o "near"); quem recebe gira 180° em Y. */
export function mirrorV3(v: V3): THREE.Vector3 {
  return new THREE.Vector3(-v[0], v[1], -v[2]);
}

export function packV3(v: THREE.Vector3): V3 {
  return [round(v.x, 4), round(v.y, 4), round(v.z, 4)];
}

function round(x: number, d: number): number {
  const k = 10 ** d;
  return Math.round(x * k) / k;
}

/** Mensagens de sala (sempre pelo canal do servidor). */
export type RoomMsg =
  | { t: 'hello'; from: string; name: string; v: number }
  | { t: 'join'; from: string; name: string; v: number }
  | { t: 'welcome'; from: string; to: string; name: string; v: number }
  | { t: 'full'; from: string; to: string }
  | { t: 'version'; from: string; to: string; v: number }
  | { t: 'sdp'; from: string; to: string; sdp: { type: string; sdp?: string } }
  | { t: 'ice'; from: string; to: string; c: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }
  | { t: 'bye'; from: string };

/** Mensagens de partida (pelo canal direto ou, sem ele, pelo servidor). */
export type GameMsg =
  | { t: 'ping'; from: string; a: number }
  | { t: 'pong'; from: string; a: number; b: number }
  | { t: 'start'; from: string; match: string; bestOf: number; hostServes: boolean }
  | { t: 'pose'; from: string; w: number; r: [number, number]; c: V3; n: V3; u: V3; h: V3 | null }
  | { t: 'toss'; from: string; n: number; w: number; p: V3; v: V3 }
  | {
      t: 'hit';
      from: string;
      n: number;
      w: number;
      p: V3;
      v: V3;
      s: V3;
      k: StrokeLabel | null;
      sk: SpinKind | null;
      f: 'red' | 'black';
      sc: boolean;
      as: number;
    }
  | { t: 'point'; from: string; n: number; win: 'near' | 'far' | null; r: string }
  | { t: 'result'; from: string; match: string; hash: string }
  | { t: 'quit'; from: string }
  | { t: 'leave'; from: string };

export type NetMsg = RoomMsg | GameMsg;

/** Resumo do placar para os dois lados confirmarem o mesmo resultado. */
export function resultHash(match: string, games: { near: number; far: number }[], perspective: 'host' | 'guest'): string {
  // Sempre no referencial do anfitrião, para os dois calcularem a mesma coisa.
  const g = games.map((x) => (perspective === 'host' ? `${x.near}-${x.far}` : `${x.far}-${x.near}`)).join(',');
  const text = `${match}|${g}`;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
