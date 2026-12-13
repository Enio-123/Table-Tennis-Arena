# Table Tennis Arena: arquitetura

Unidades em metros, segundos e radianos. Origem no centro da mesa, no chão. +Z aponta para o jogador local (lado `near`), +Y para cima, +X é a direita do jogador local. Mesa, rede e bola nas medidas da ITTF (2,74 x 1,525 x 0,76 m; rede 15,25 cm; bola 40 mm, 2,7 g).

## Laço principal

- Física em passo fixo de **240 Hz** (`core/FixedLoop.ts`), independente do FPS; o desenho interpola entre estados.
- Visão computacional num **Web Worker** de módulo (`vision/vision.worker.ts`), no ritmo da câmera. Cada resultado tem carimbo de tempo; o jogo compensa o atraso prevendo a pose para o instante de cada passo da física.
- Os módulos conversam por um `EventBus` tipado (`core/EventBus.ts`, contrato em `game/types.ts`).
- Qualquer coisa que move uma raquete é um `PaddleDriver` (`game/types.ts`): câmera, mouse, IA ou adversário da rede. O motor do jogo não sabe qual é.

## Os 12 módulos do prompt

| Módulo | Onde está | O que faz |
|---|---|---|
| CameraManager | `vision/CameraManager.ts` | Permissão, escolha da câmera, resolução e quadros por segundo reais |
| HumanTrackingEngine | `vision/HumanTrackingEngine.ts` | MediaPipe Pose (full, ou lite em computador lento) + Hands no worker; Hands roda num recorte ampliado em volta do punho da raquete (imagem da câmera em resolução cheia). Quadril e ombros filtrados na imagem (One Euro), corpo em metros (escala pelos ombros), punho da raquete corrigido pelo punho da mão, corpo continua presente por 0,3 s numa falha curta |
| PaddleTrackingEngine | `vision/PaddleTrackingEngine.ts`, `vision/GripModel.ts`, `vision/MotionFilter.ts` | Raquete por várias pistas: mão (Hands) + pegada aprendida, pontos da mão do Pose, antebraço e cor da borracha. Cada pista prevê o centro da lâmina na imagem; a mancha de cor só entra se estiver no portão previsto e com tamanho de lâmina; fusão pelo inverso da variância; confiança pela incerteza final. Centro filtrado por Kalman de aceleração constante (prevê a posição no atraso). Fontes: `cor+mão`, `cor+punho`, `cor+braço`, `mão`, `punho`, `braço`, `cor` |
| Detector de cor treinado | `vision/ColorLearner.ts`, `vision/ColorSegmenter.ts` | Histogramas YCbCr (2048 caixas) da borracha (quadrado da calibração) e do resto da imagem; tabela de razão de verossimilhança por face com limiar que sobe até o fundo confundir no máximo 0,3%; manchas por componentes conectados com solidez (quanto parece uma elipse) |
| MotionAnalysisEngine | `vision/MotionAnalysisEngine.ts` | Fases do golpe (preparação, execução, finalização) e tipo (forehand/backhand, topspin, backspin, sidespin, smash, bloqueio, saque) |
| CalibrationEngine | `vision/CalibrationEngine.ts`, `ui/calibrationScreen.ts` | 12 passos com aprovação por medida real; perfil salvo no navegador (`vision/profile.ts`) |
| PhysicsEngine | `physics/PhysicsEngine.ts`, `physics/params.ts` | RK4, gravidade, arrasto, Magnus, decaimento do giro, quiques com atrito, rede e fita, contato com raquete varrido no passo |
| GameEngine | `game/GameEngine.ts`, `game/Referee.ts`, `game/MatchScore.ts` | Estados da partida, juiz ITTF (saque, voleio, dois quiques, rede), placar, modos de treino |
| AIEngine | `ai/` | Previsão de trajetória com a mesma física, solver de golpe com efeito, modelo do jogador que aprende onde você erra, 4 níveis |
| MultiplayerEngine | `net/` | Sala por código, sinalização e relé (Supabase Realtime), WebRTC direto, relógio sincronizado, autoridade de quem recebe, volta no tempo, confirmação do resultado pelos dois |
| PerformanceAnalyzer | `analysis/PerformanceAnalyzer.ts`, `analysis/History.ts` | Relatório pós-partida separando medido, estimado e assistido; histórico local |
| RenderingEngine | `rendering/` | Cena (piso neon, mesa, atleta MakeHuman em holograma azul com pegada clássica por IK), câmera em primeira pessoa, qualidade adaptável |
| AudioEngine | `audio/AudioEngine.ts` | Sons sintetizados de quique, rede, raquete e interface (sem arquivos de áudio) |

## Toque da raquete real (`game/drivers/CameraDriver.ts`)

A cada passo de 240 Hz:
1. A pose da raquete para o instante do passo vem do rastreador (amostra + velocidade + atraso medido) e corrige suavemente a pose atual.
2. **Validação temporal:** amostra com no máximo 120 ms e confiança mínima de 35%.
3. **Validação espacial:** a bola precisa cruzar o plano da lâmina dentro do raio da lâmina mais a tolerância (2 cm de medida + até 6 cm se a assistência estiver ligada + até 3 cm pela confiança).
4. A bola precisa estar se aproximando da face.
5. A saída vem do impulso físico (restituição e atrito da borracha) com a velocidade medida da raquete. A assistência, se escolhida, só corrige a direção depois, e o toque fica marcado como assistido.

## Online (`net/`)

- `signal.ts`: canal `tta-CÓDIGO` no Supabase Realtime (Phoenix sobre WebSocket, broadcast, sem tabelas), limitado a 30 mensagens por segundo por jogador.
- `PeerLink.ts`: WebRTC com dois canais (`ctl` confiável e `fast` sem retransmissão), STUN do Google e da Cloudflare; sem caminho direto em 6 s passa a usar o relé do servidor. Ping a cada 1 s e sincronia de relógio pela amostra de menor RTT.
- `Room.ts`: criar/entrar, sala cheia, versão diferente, sala não encontrada, saída do outro jogador.
- `OnlineSync.ts`: cada lado simula com ele mesmo como `near`; as mensagens vão no referencial de quem envia e são espelhadas (x, z invertidos). Quem recebe a bola decide o ponto; o outro segura o resultado até a confirmação ou até um toque remoto que chega atrasado (volta até 0,5 s no histórico da bola e refaz a física). No fim, um código do resultado vai pelos dois caminhos e os dois lados conferem.

## Testes

`npm test` roda os testes de núcleo, física, regras, IA, mouse, câmera (toque fundido com rastreador falso, máquina de bolas), visão (segmentação, corpo, raquete, golpes), salas e partida online completa com atraso, e armazenamento.
