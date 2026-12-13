import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Rig } from '../src/rendering/humanoid/Rig';

/** Braço sintético em T: ombro -> cotovelo (30 cm) -> punho (28 cm). */
function makeArm() {
  const root = new THREE.Group();
  const arm = new THREE.Bone(); arm.name = 'mixamorigRightArm';
  const fore = new THREE.Bone(); fore.name = 'mixamorigRightForeArm'; fore.position.set(-0.3, 0, 0);
  const hand = new THREE.Bone(); hand.name = 'mixamorigRightHand'; hand.position.set(-0.28, 0, 0);
  arm.position.set(-0.2, 1.4, 0);
  root.add(arm); arm.add(fore); fore.add(hand);
  root.updateMatrixWorld(true);
  return { root, rig: new Rig(root) };
}

describe('Rig', () => {
  it('lê nomes com ou sem prefixo mixamorig', () => {
    const { rig } = makeArm();
    expect(rig.has('RightForeArm')).toBe(true);
  });
  it('IK de dois ossos leva o punho ao alvo e respeita o comprimento dos ossos', () => {
    const { rig } = makeArm();
    const target = new THREE.Vector3(-0.35, 1.05, 0.3);
    rig.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', target, new THREE.Vector3(-0.8, 1.1, -0.3));
    expect(rig.pos('RightHand').distanceTo(target)).toBeLessThan(1e-3);
    expect(rig.pos('RightArm').distanceTo(rig.pos('RightForeArm'))).toBeCloseTo(0.3, 4);
    expect(rig.pos('RightForeArm').distanceTo(rig.pos('RightHand'))).toBeCloseTo(0.28, 4);
  });
  it('cotovelo vai para o lado do polo', () => {
    const { rig } = makeArm();
    rig.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', new THREE.Vector3(-0.35, 1.05, 0.3), new THREE.Vector3(-0.8, 1.1, -0.3));
    expect(rig.pos('RightForeArm').x).toBeLessThan(-0.3);
  });
  it('alvo fora do alcance estica o braço sem quebrar', () => {
    const { rig } = makeArm();
    rig.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', new THREE.Vector3(-3, 1.4, 0), new THREE.Vector3(0, 1.4, -1));
    const d = rig.pos('RightArm').distanceTo(rig.pos('RightHand'));
    expect(d).toBeGreaterThan(0.575);
    expect(d).toBeLessThanOrEqual(0.58 + 1e-6);
  });
  it('reset volta à pose original', () => {
    const { rig } = makeArm();
    const before = rig.pos('RightHand').clone();
    rig.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', new THREE.Vector3(-0.35, 1.05, 0.3), new THREE.Vector3(-0.8, 1.1, -0.3));
    rig.reset();
    rig.bone('RightArm').updateMatrixWorld(true);
    expect(rig.pos('RightHand').distanceTo(before)).toBeLessThan(1e-6);
  });
});
