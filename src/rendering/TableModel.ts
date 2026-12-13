import * as THREE from 'three';
import { NET, TABLE } from '../core/constants';
import { PALETTE } from './palette';

/** Mesa oficial em escala real: tampo, linhas, rede, suportes e pés. */
export function createTable(): THREE.Group {
  const g = new THREE.Group();
  g.name = 'Table';
  const topY = TABLE.height - TABLE.topThickness / 2;

  // Tampo azul-claro como na referência; laterais do tampo em tom creme.
  const topMat = new THREE.MeshStandardMaterial({ color: PALETTE.tableTop, roughness: 0.55, metalness: 0.0 });
  const edgeMat = new THREE.MeshStandardMaterial({ color: PALETTE.tableEdge, roughness: 0.5 });
  const underMat = new THREE.MeshStandardMaterial({ color: PALETTE.frame, roughness: 0.9 });
  const top = new THREE.Mesh(new THREE.BoxGeometry(TABLE.width, TABLE.topThickness, TABLE.length), [
    edgeMat, edgeMat, topMat, underMat, edgeMat, edgeMat,
  ]);
  top.position.y = topY;
  top.receiveShadow = true;
  top.name = 'TableTop';
  g.add(top);

  // Linhas brancas: bordas (2 cm) e linha central (3 mm, regra 2.1.7).
  const lineMat = new THREE.MeshBasicMaterial({ color: PALETTE.tableLines });
  const lw = TABLE.lineWidth;
  const y = TABLE.height + 0.0006;
  const addLine = (w: number, l: number, x: number, z: number) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, l), lineMat);
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, y, z);
    g.add(m);
  };
  addLine(lw, TABLE.length, -TABLE.width / 2 + lw / 2, 0);
  addLine(lw, TABLE.length, TABLE.width / 2 - lw / 2, 0);
  addLine(TABLE.width, lw, 0, -TABLE.length / 2 + lw / 2);
  addLine(TABLE.width, lw, 0, TABLE.length / 2 - lw / 2);
  addLine(0.003, TABLE.length, 0, 0);

  // Base maciça central (pedestal), como na referência.
  const baseMat = new THREE.MeshStandardMaterial({ color: PALETTE.base, roughness: 0.7, metalness: 0.1 });
  const darkMat = new THREE.MeshStandardMaterial({ color: PALETTE.frame, roughness: 0.85 });
  const baseH = TABLE.height - TABLE.topThickness - 0.09;
  const pedestal = new THREE.Mesh(new THREE.BoxGeometry(0.72, baseH, 1.5), baseMat);
  pedestal.position.y = baseH / 2;
  pedestal.castShadow = true;
  pedestal.receiveShadow = true;
  g.add(pedestal);
  const apron = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.09, 1.9), darkMat);
  apron.position.y = baseH + 0.045;
  g.add(apron);

  g.add(createNet());
  return g;
}

function createNet(): THREE.Group {
  const net = new THREE.Group();
  net.name = 'Net';
  const span = TABLE.width + NET.overhang * 2;
  const meshMat = new THREE.MeshStandardMaterial({
    color: PALETTE.net,
    transparent: true,
    opacity: 0.55,
    roughness: 0.9,
    side: THREE.DoubleSide,
  });
  const body = new THREE.Mesh(new THREE.PlaneGeometry(span, NET.height - 0.015), meshMat);
  body.position.set(0, TABLE.height + (NET.height - 0.015) / 2, 0);
  net.add(body);
  const tape = new THREE.Mesh(
    new THREE.BoxGeometry(span, 0.015, 0.004),
    new THREE.MeshStandardMaterial({ color: PALETTE.netTape, roughness: 0.6 }),
  );
  tape.position.set(0, TABLE.height + NET.height - 0.0075, 0);
  net.add(tape);
  const postMat = new THREE.MeshStandardMaterial({ color: PALETTE.netPost, metalness: 0.5, roughness: 0.45 });
  for (const sx of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, NET.height + 0.02, 12), postMat);
    post.position.set((sx * span) / 2, TABLE.height + NET.height / 2 - 0.01, 0);
    net.add(post);
  }
  return net;
}
