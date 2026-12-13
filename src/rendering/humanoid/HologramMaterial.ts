import * as THREE from 'three';
import { PALETTE } from '../palette';

/**
 * Material azul monocromático do adversário, como na imagem de referência:
 * sombreamento suave de verdade (luz da cena) mais um contorno claro nas
 * bordas (fresnel), para o corpo se destacar do fundo escuro. Cada peça
 * (pele, camiseta, short, tênis) usa um tom de azul diferente para a pessoa
 * ser reconhecida de longe.
 */
export function createHologramMaterial(color: number = PALETTE.hologram, rim = 0.55, emissive = 0.28): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color,
    emissive: new THREE.Color(color).multiplyScalar(emissive),
    roughness: 0.62,
    metalness: 0.0,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRim = { value: new THREE.Color(PALETTE.hologramEdge) };
    shader.uniforms.uRimK = { value: rim };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRim;\nuniform float uRimK;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        float rimF = 1.0 - clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0);
        totalEmissiveRadiance += uRim * pow(rimF, 2.4) * uRimK;`,
      );
  };
  mat.customProgramCacheKey = () => `tta-hologram-${rim}`;
  return mat;
}
