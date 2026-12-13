/** Contrato de eventos entre os 12 módulos. Cresce a cada fase. */
export interface ArenaEvents extends Record<string, unknown> {
  'loop:fixed': { dt: number; tick: number };
  'loop:frame': { alpha: number; frameMs: number };
  'perf:sample': { fps: number; frameMs: number; simStepsLastFrame: number };
  'app:error': { module: string; message: string };
}
