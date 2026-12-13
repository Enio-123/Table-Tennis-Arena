/**
 * Medidas oficiais (ITTF Handbook, regras 2.1 a 2.4). Unidades em metros.
 * Origem do mundo: centro da mesa no chão. Eixo Z aponta para o jogador local,
 * eixo Y para cima, eixo X para a direita do jogador local.
 */
export const TABLE = {
  length: 2.74,
  width: 1.525,
  height: 0.76,
  topThickness: 0.025,
  lineWidth: 0.02,
} as const;

export const NET = {
  height: 0.1525,
  /** A rede passa 15,25 cm para fora de cada lateral da mesa. */
  overhang: 0.1525,
} as const;

export const BALL = {
  diameter: 0.04,
  mass: 0.0027,
} as const;

/**
 * Olho da câmera em primeira pessoa: um pouco acima e atrás da cabeça real de
 * um jogador em posição de base, para a raquete aparecer na tela no ponto de
 * contato (a ~1 m de altura, perto da linha de fundo).
 */
export const PLAYER_VIEW = {
  eyeHeight: 1.5,
  distanceFromEdge: 0.83,
} as const;

/** Passo fixo da simulação (s). A física roda a 240 Hz, independente do FPS. */
export const FIXED_DT = 1 / 240;
