import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createTable } from '../src/rendering/TableModel';
import { NET, TABLE } from '../src/core/constants';

describe('Mesa', () => {
  it('tem as medidas oficiais da ITTF', () => {
    const t = createTable();
    const top = t.getObjectByName('TableTop') as THREE.Mesh;
    const box = new THREE.Box3().setFromObject(top);
    const size = box.getSize(new THREE.Vector3());
    expect(size.x).toBeCloseTo(TABLE.width, 3);
    expect(size.z).toBeCloseTo(TABLE.length, 3);
    expect(box.max.y).toBeCloseTo(TABLE.height, 3);
  });
  it('rede com 15,25 cm de altura sobre o tampo', () => {
    const net = createTable().getObjectByName('Net')!;
    const box = new THREE.Box3().setFromObject(net);
    expect(box.max.y - TABLE.height).toBeCloseTo(NET.height, 3);
  });
});
