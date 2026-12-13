import * as THREE from 'three';
import { PALETTE } from './palette';

/**
 * Piso escuro com grade azul. A grade é desenhada no shader (linhas anti-serrilhadas
 * com fwidth) e some com a distância, para ficar discreta e não competir com a mesa.
 */
export function createNeonFloor(size = 60, cell = 0.9): THREE.Mesh {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uBase: { value: new THREE.Color(PALETTE.floor) },
      uGrid: { value: new THREE.Color(PALETTE.grid) },
      uAccent: { value: new THREE.Color(PALETTE.gridAccent) },
      uCell: { value: cell },
      uFade: { value: 16.0 },
      uIntensity: { value: 1.0 },
      uGlow: { value: new THREE.Color(PALETTE.floorGlow) },
      uGlowPos: { value: new THREE.Vector2(-1.3, 1.1) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uBase; uniform vec3 uGrid; uniform vec3 uAccent;
      uniform float uCell; uniform float uFade; uniform float uIntensity;
      uniform vec3 uGlow; uniform vec2 uGlowPos;
      varying vec3 vWorld;
      float gridLine(vec2 p, float cell, float width) {
        vec2 g = abs(fract(p / cell - 0.5) - 0.5) / fwidth(p / cell);
        return 1.0 - min(min(g.x, g.y) / width, 1.0);
      }
      void main() {
        vec2 p = vWorld.xz;
        // Grade da referência: linhas principais a cada célula e uma segunda
        // linha paralela deslocada de 1/4 em algumas faixas, como na imagem.
        float main = gridLine(p, uCell, 1.25);
        float second = gridLine(p + uCell * 0.22, uCell * 3.0, 0.9);
        float d = length(p);
        float fade = 0.25 + 0.75 * exp(-pow(d / uFade, 2.0));
        // Mancha de luz refletida no piso (reflexo da luz principal).
        float pool = exp(-pow(length(p - uGlowPos) / 1.1, 2.0));
        float tableGlow = exp(-pow(d / 2.6, 2.0)) * 0.12;
        vec3 col = uBase * (1.0 + tableGlow * 3.0);
        col = mix(col, uGlow * 0.55, pool * 0.55);
        col += uGrid * main * 0.95 * fade * uIntensity;
        col += uAccent * second * 0.35 * fade * uIntensity;
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.name = 'NeonFloor';
  return mesh;
}
