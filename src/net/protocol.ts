import * as THREE from 'three';
import type { SpinKind } from '../ai/PlayerModel';
import type { StrokeLabel } from '../game/types';

/** Versão do protocolo: jogadores com versões diferentes não entram na mesma sala. */
export const PROTOCOL_VERSION = 1;

export { CODE_ALPHABET, CODE_LENGTH, makeRoomCode, normalizeCode, isValidCode, makeId } from './codes';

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

/**
 * Mensagens da câmera do celular (canal tta-cam-CÓDIGO). O celular manda o
 * vídeo pela conexão direta (WebRTC); o canal só apresenta os dois lados e
 * troca os dados da conexão (sdp e ice, os mesmos tipos das salas).
 */
export type CamMsg =
  | { t: 'cam-hello'; from: string; role: 'pc' | 'celular'; to?: string; v: number }
  | { t: 'cam-info'; from: string; to: string; w: number; h: number; fps: number; facing: string; label: string }
  | { t: 'cam-bye'; from: string; to?: string };

export type NetMsg = RoomMsg | GameMsg | CamMsg;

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
