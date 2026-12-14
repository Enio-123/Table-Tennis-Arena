import type { Keep30State } from './Keep30';

/**
 * As quatro medidas de quadros por segundo, do sensor até o jogo. Separadas,
 * elas dizem onde os quadros se perdem: na câmera (pouca luz ou modo lento),
 * na página (computador ocupado desenhando) ou na análise (visão lenta).
 */
export interface CameraRates {
  /** Quadros/s que a câmera entrega ao navegador. */
  source: number;
  /** Quadros/s que a câmera promete no modo combinado (0 = não informado). */
  mode: number;
  /** Quadros/s que chegam à página. */
  page: number;
  /** Quadros/s analisados (o que o jogo usa). */
  analyzed: number;
  latencyMs: number;
  keep30?: Keep30State;
  /** Vídeo da câmera do celular pela rede (source = quadros que chegam pelo Wi-Fi). */
  phone?: boolean;
}

export type RateIssue = 'escuro' | 'modo' | 'pagina' | 'analise' | null;

/** Onde os quadros estão se perdendo (ou null se está tudo bem). */
export function rateIssue(r: CameraRates): RateIssue {
  const src = r.source || r.page;
  if (src > 0 && src < 20) return r.mode > 0 && r.mode < 24 ? 'modo' : 'escuro';
  if (r.page > 0 && src >= 20 && r.page < src * 0.75) return 'pagina';
  if (r.analyzed > 0 && (r.analyzed < 15 || (src >= 20 && r.analyzed < src * 0.6))) return 'analise';
  return null;
}

/** Texto curto do indicador da câmera no HUD: "Câmera 30 fps · 26 ms", "Câmera 15 de 30 fps · 26 ms". */
export function cameraChip(r: CameraRates): string {
  const src = Math.round(r.source || r.page || r.analyzed);
  const mode = Math.round(r.mode);
  const a = Math.round(r.analyzed);
  let s = `${r.phone ? 'Celular' : 'Câmera'} ${src}`;
  if (src > 0 && mode >= 24 && src < mode * 0.8) s += ` de ${mode}`;
  s += ' fps';
  s += a > 0 && src > 0 && a < src * 0.8 ? ` · análise ${a}/s` : ` · ${Math.round(r.latencyMs)} ms`;
  return s;
}

/** Aviso para o jogador quando os quadros se perdem em algum ponto (ou null). */
export function rateMessage(r: CameraRates): string | null {
  const issue = rateIssue(r);
  const src = Math.round(r.source || r.page);
  const mode = Math.round(r.mode);
  switch (issue) {
    case 'escuro': {
      if (r.phone) {
        // Celular: ou a câmera dele baixou os quadros (pouca luz), ou o Wi-Fi não está dando conta.
        if (mode > 0 && mode < 24) return `A câmera do celular está em ${mode} quadros/s (pouca luz): acenda a luz ou fique de frente para uma janela`;
        return `Chegam só ${src}${mode >= 24 ? ` dos ${mode}` : ''} quadros/s do celular: aproxime o celular do roteador (Wi-Fi de 5 GHz se tiver) e feche outros apps nele`;
      }
      if (mode < 24) return `Câmera mandando só ${src} quadros/s (pouca luz): acenda a luz ou fique de frente para uma janela`;
      const head = `Câmera em ${src} de ${mode} quadros/s`;
      switch (r.keep30) {
        case 'observando':
        case 'testando':
          return `${head}: travando a exposição para voltar a ${mode}...`;
        case 'sem-controle':
          return `${head}: está escuro para ela e ela não deixa travar a exposição. Acenda a luz`;
        case 'sem-ganho':
          return `${head}: travar a exposição não ajudou. Acenda a luz ou fique de frente para uma janela`;
        case 'escuro-demais':
          return `${head}: travada, a imagem fica escura demais. Acenda a luz`;
        case 'ja-manual':
          return `${head}: a exposição está no manual (ajustada em outro programa). Diminua a exposição lá ou acenda a luz`;
        case 'travada':
          return `${head} mesmo com a exposição travada: acenda a luz`;
        default:
          return `${head}: está escuro para ela. Acenda a luz ou ligue "Manter 30 quadros" nas Configurações`;
      }
    }
    case 'modo':
      if (r.phone) return `A câmera do celular está em ${mode} quadros/s (pouca luz): acenda a luz ou fique de frente para uma janela`;
      return `Esta câmera só oferece ${mode} quadros/s ao navegador: golpes rápidos podem escapar`;
    case 'pagina':
      return `O jogo só está pegando ${Math.round(r.page)} dos ${src} quadros da câmera: use Gráficos Baixa`;
    case 'analise':
      return `Análise lenta (${Math.round(r.analyzed)} quadros/s): feche programas pesados ou use Gráficos Baixa`;
    default:
      return null;
  }
}

/** Texto do estado da opção "Manter 30 quadros" (calibração e painel de desempenho). */
export function keep30Text(state: Keep30State | undefined): string {
  switch (state) {
    case 'observando':
      return 'automática (manter 30 ligado)';
    case 'testando':
      return 'travando para manter os quadros...';
    case 'travada':
      return 'travada para manter os quadros';
    case 'sem-controle':
      return 'automática (a câmera não deixa travar)';
    case 'sem-ganho':
      return 'automática (travar não ajudou)';
    case 'escuro-demais':
      return 'automática (travada ficou escura demais)';
    case 'ja-manual':
      return 'manual (ajustada fora do jogo)';
    default:
      return 'automática';
  }
}
