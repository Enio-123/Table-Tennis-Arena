import type { TrackState } from '../vision/VisionSystem';

const BONES: [number, number][] = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [24, 26], [25, 27], [26, 28],
];

/**
 * Desenha a imagem da câmera espelhada (como um espelho, mais natural) com o
 * esqueleto, as mãos, a mancha da borracha e o quadrado de amostra.
 */
export function drawPreview(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement | null,
  s: TrackState | null,
  opts: { box?: [number, number, number, number]; paddleWrist: number },
): void {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  ctx.save();
  ctx.fillStyle = '#02050c';
  ctx.fillRect(0, 0, W, H);
  if (video && video.videoWidth) {
    ctx.translate(W, 0);
    ctx.scale(-1, 1);
    ctx.globalAlpha = 0.85;
    ctx.drawImage(video, 0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  const X = (x: number) => (1 - x) * W;
  const Y = (y: number) => y * H;
  if (opts.box) {
    const [x0, y0, x1, y1] = opts.box;
    ctx.strokeStyle = '#5fd0ff';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(X(x1), Y(y0), (x1 - x0) * W, (y1 - y0) * H);
    ctx.setLineDash([]);
  }
  const pose = s?.result.pose;
  if (pose) {
    ctx.strokeStyle = 'rgba(80, 150, 255, 0.9)';
    ctx.lineWidth = 3;
    for (const [a, b] of BONES) {
      const pa = pose.image[a], pb = pose.image[b];
      if ((pa.v ?? 1) < 0.4 || (pb.v ?? 1) < 0.4) continue;
      ctx.beginPath();
      ctx.moveTo(X(pa.x), Y(pa.y));
      ctx.lineTo(X(pb.x), Y(pb.y));
      ctx.stroke();
    }
    const w = pose.image[opts.paddleWrist];
    if (w) {
      ctx.fillStyle = '#5fd0ff';
      ctx.beginPath();
      ctx.arc(X(w.x), Y(w.y), 7, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  for (const hand of s?.result.hands ?? []) {
    ctx.fillStyle = 'rgba(200, 230, 255, 0.9)';
    for (const p of hand.image) {
      ctx.beginPath();
      ctx.arc(X(p.x), Y(p.y), 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const ps = s?.paddle;
  const blob = ps?.blob;
  if (blob && ps?.present) {
    ctx.strokeStyle = ps.visibleFace === 'red' ? '#ff5c6c' : '#ffffff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(X(blob.cx), Y(blob.cy), (blob.major / 320) * W, Math.max(2, (blob.minor / 320) * W), -blob.angle, 0, Math.PI * 2);
    ctx.stroke();
  }
  // Centro da lâmina usado pelo jogo e de onde ele veio (mão, punho, braço, cor).
  if (ps?.present && ps.img && ps.source !== 'perdida') {
    const x = X(ps.img.x), y = Y(ps.img.y);
    ctx.strokeStyle = ps.confidence >= 0.35 ? '#5fd0ff' : '#ff9aa4';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - 9, y);
    ctx.lineTo(x + 9, y);
    ctx.moveTo(x, y - 9);
    ctx.lineTo(x, y + 9);
    ctx.stroke();
    if (W >= 640) {
      // Só na prévia grande (calibração); na miniatura da partida fica só a cruz.
      const label = `raquete: ${ps.source} ${Math.round(ps.confidence * 100)}%`;
      const color = ctx.strokeStyle;
      ctx.font = '600 15px system-ui, sans-serif';
      const tw = ctx.measureText(label).width;
      const lx = Math.min(x + 12, W - tw - 10);
      ctx.fillStyle = 'rgba(2, 5, 12, 0.72)';
      ctx.fillRect(lx - 5, y - 27, tw + 10, 22);
      ctx.fillStyle = color;
      ctx.fillText(label, lx, y - 10);
    }
  }
  ctx.restore();
}
