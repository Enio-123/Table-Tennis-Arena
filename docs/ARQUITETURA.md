# Table Tennis Arena: arquitetura

Unidades em metros, segundos e radianos. Origem no centro da mesa, no chão. +Z aponta para o jogador local (lado `near`), +Y para cima, +X é a direita do jogador local. Mesa, rede e bola nas medidas da ITTF (2,74 x 1,525 x 0,76 m; rede 15,25 cm; bola 40 mm, 2,7 g).

## Laço principal

- Física em passo fixo de **240 Hz** (`core/FixedLoop.ts`), independente do FPS; o desenho interpola entre estados.
- Visão computacional num **Web Worker** de módulo (`vision/vision.worker.ts`), no ritmo da câmera. Cada resultado tem carimbo de tempo. Quadro que chega com o worker ocupado fica guardado (só o mais novo) e vai assim que ele termina, nunca fora de ordem. O jogo não prevê a pose (a previsão amplificava o tremido da webcam): a raquete desenhada é a medida, com o atraso da câmera, e é ela que bate na bola. No modo 2D, entre duas medidas, `game/drivers/Smoother2D.ts` desenha a raquete numa curva de Hermite pelas medidas filtradas (quadros intermediários), com no máximo um intervalo de previsão e a diferença de cada medida nova desfeita aos poucos.
- Os módulos conversam por um `EventBus` tipado (`core/EventBus.ts`, contrato em `game/types.ts`).
- Qualquer coisa que move uma raquete é um `PaddleDriver` (`game/types.ts`): câmera, mouse, IA ou adversário da rede. O motor do jogo não sabe qual é.

## Os 12 módulos do prompt

| Módulo | Onde está | O que faz |
|---|---|---|
| CameraManager | `vision/CameraManager.ts` | Permissão, escolha da câmera, pedido de modo com 24+ quadros por segundo (volta ao pedido antigo se não houver), modo combinado, quadros entregues pela câmera (contador do vídeo) e quadros que chegam à página, trava/destrava da exposição (`vision/Keep30.ts` decide quando, medindo) |
| HumanTrackingEngine | `vision/HumanTrackingEngine.ts` | MediaPipe Pose (full, ou lite em computador lento) + Hands no worker; Hands roda num recorte ampliado em volta do punho da raquete (imagem da câmera em resolução cheia). Quadril e ombros filtrados na imagem (One Euro), corpo em metros (escala pelos ombros), punho da raquete corrigido pelo punho da mão, corpo continua presente por 0,3 s numa falha curta |
| PaddleTrackingEngine | `vision/PaddleTrackingEngine.ts`, `vision/GripModel.ts`, `vision/MotionFilter.ts` | Raquete por várias pistas: mão (Hands) + pegada aprendida, pontos da mão do Pose, antebraço e cor da borracha. Cada pista prevê o centro da lâmina na imagem; a mancha de cor só entra se estiver no portão previsto e com tamanho de lâmina; fusão pelo inverso da variância; confiança pela incerteza final. A profundidade vem só do punho + pegada (a cor só refina lado e altura), presa ao alcance do braço, com o viés de cada pista corrigido na troca de pista. Centro filtrado por Kalman de aceleração constante robusto (salto isolado ignorado, golpe confirmado por dois quadros, Huber). Fontes: `cor+mão`, `cor+punho`, `cor+braço`, `mão`, `punho`, `braço`, `cor` |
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

## Raquete pela câmera: 2D (padrão) e 3D (`game/drivers/CameraDriver.ts`)

O `CameraDriver` tem dois modos (Configurações > Raquete pela câmera; o padrão é 2D).

### 2D estável (`game/drivers/Pointer2D.ts`, `game/ShotModel.ts`)

1. **Centralizar:** a raquete parada por meio segundo guarda o ponto da imagem (centro da lâmina fundido: borracha + mão + punho), a largura dos ombros na imagem e a altura do nariz. Esse ponto vira o meio da linha.
2. **Mapa:** lado e altura no jogo = deslocamento na imagem x metros por unidade (largura real dos ombros pela sua altura ÷ largura na imagem) x 1,3 x alcance das Configurações. A escala acompanha devagar quem chega mais perto (só com o tronco de frente). Filtro de Kalman robusto por eixo (o mesmo do 3D), preso ao limitador. Entre duas medidas, quadros intermediários (`game/drivers/Smoother2D.ts`): curva de Hermite pelas medidas filtradas, desenhada meio intervalo atrás da última medida no Equilibrado (um intervalo no Liso, zero no Menor atraso); a diferença de cada medida nova é desfeita em um intervalo (mínimo 50 ms) e um filtro 1€ (2,5 Hz parado, +10 Hz por m/s) tira o tremido da raquete parada. O modo antigo (aproximação em ~35 ms até a última medida) continua nos testes como "degraus".
3. **Profundidade automática:** plano 3 cm depois do limite (21 cm antes da linha branca); quando a bola não chega lá numa altura boa, o plano vem até o limite, nunca para dentro da mesa.
4. **Ângulo automático:** a face virada para a mesa é a cor que a câmera vê (dois quadros seguidos para trocar; sem cor, pelo lado do corpo); o giro da lâmina vem do punho até o centro da lâmina na imagem.
5. **Toque:** a bola cruza o plano dentro da elipse da lâmina + raio da bola + margem (5 cm + até 4 cm de assistência + até 2 cm pela confiança, perto dos 17 cm do mouse). Mesmas validações de tempo e confiança do 3D (raquete translúcida não bate). A física da raquete fica desligada.
6. **Golpe:** pico de velocidade da raquete na imagem nos últimos 0,18 s dá o tipo (subindo = topspin, descendo = backspin, lado = lateral, rápido e alto = smash, parado = bloqueio) e a força; o `ShotModel` (o mesmo do mouse) resolve a saída para cair na mesa. Toque marcado como da câmera, com direção assistida.
7. **Corpo e saque:** o corpo e a cabeça da câmera em primeira pessoa vêm do meio dos ombros e do nariz (o quadril pode estar fora da imagem); o gesto do saque é a mão livre subindo rápido, no mesmo mapa.

### 3D (experimental)

A cada passo de 240 Hz:
1. A pose medida da raquete (sem previsão) mais o deslocamento da centralização vira o alvo, preso ao limitador (18 cm antes da linha branca do fundo, nunca dentro da mesa). A raquete desliza até o alvo em ~30 ms. Antes de centralizar ela fica no meio da linha, fora da mesa.
2. **Inclinação:** a medida pesa 80% e a face virada para a mesa 20% (a inclinação é a medida mais fraca de uma webcam).
3. **Validação temporal:** imagem com no máximo 250 ms e confiança mínima de 20%. Fora disso a raquete fica translúcida e não bate.
4. **Validação espacial:** a bola cruza o plano da lâmina, ou entra na "casca" da lâmina (3,5 a 9,5 cm de tolerância de profundidade, mais no saque), dentro da elipse da lâmina mais a tolerância das bordas (2 cm + até 6 cm de assistência + até 3 cm pela confiança).
5. A bola precisa estar se aproximando da face. Se a face estiver a mais de 45 graus da direção de onde a bola vem, ela gira só até 45 graus (toque marcado como tolerante).
6. A saída vem do impulso físico (restituição e atrito da borracha) com a velocidade medida da raquete. A assistência, se escolhida, só corrige a direção depois, e o toque fica marcado como assistido.

## Online (`net/`)

- `signal.ts`: canal `tta-CÓDIGO` no Supabase Realtime (Phoenix sobre WebSocket, broadcast, sem tabelas), limitado a 30 mensagens por segundo por jogador.
- `PeerLink.ts`: WebRTC com dois canais (`ctl` confiável e `fast` sem retransmissão), STUN do Google e da Cloudflare; sem caminho direto em 6 s passa a usar o relé do servidor. Ping a cada 1 s e sincronia de relógio pela amostra de menor RTT.
- `Room.ts`: criar/entrar, sala cheia, versão diferente, sala não encontrada, saída do outro jogador.
- `OnlineSync.ts`: cada lado simula com ele mesmo como `near`; as mensagens vão no referencial de quem envia e são espelhadas (x, z invertidos). Quem recebe a bola decide o ponto; o outro segura o resultado até a confirmação ou até um toque remoto que chega atrasado (volta até 0,5 s no histórico da bola e refaz a física). No fim, um código do resultado vai pelos dois caminhos e os dois lados conferem.

## Câmera do celular (`net/PhoneCam.ts`, `phone/phoneSender.ts`, `ui/phonePairing.ts`)

- O PC (`PhoneCamHost`) guarda um código de 5 letras no navegador e mostra o QR code de `?celular=CÓDIGO`. O canal `cam-CÓDIGO` do Supabase Realtime só apresenta os dois lados (`cam-hello`, `cam-info`, `cam-bye`) e troca `sdp`/`ice`; o vídeo vai pela conexão direta.
- Quem oferece é sempre o celular (`PhoneCamSender`); o PC responde. Os dois mandam "oi" a cada 2 s enquanto esperam, então tanto faz quem abre primeiro, e o PC aceita a oferta de um celular que ele ainda não conhecia. Depois de uma queda (ou de recarregar a página de um dos dois) a conexão volta sozinha. Ao vivo com um celular, o PC ignora outro até o primeiro sair.
- O vídeo entra no `CameraManager` como câmera externa (`startExternal`): o resto do rastreamento não muda. O modo prometido vem do `cam-info` do celular, a exposição não é controlada pelo PC, `stop()` não para as trilhas (a conexão continua para a próxima partida) e `failExternal` mostra o motivo da queda. O `VisionSystem` pede o vídeo ao `phone` (o aplicativo, que abre o QR code) quando a câmera escolhida é `celular` e troca para o vídeo novo sem parar a partida quando o celular reconecta (`attachPhone`).
- A página do celular é carregada à parte (`main.ts` escolhe pela URL): só câmera e conexão, sem o jogo 3D.

## Testes

`npm test` roda os testes de núcleo, física, regras, IA, mouse, câmera (toque fundido com rastreador falso, máquina de bolas), câmera 2D (mapa, centralização, face, golpe, máquina de bolas e saque com a câmera sintética, inclusive a 15 quadros/s colado na câmera sem o quadril na imagem, nos modos degraus e Equilibrado), quadros intermediários (atraso, quanto passa do ponto, pulos, tranco e tremido de cada modo), visão (segmentação, corpo, raquete, golpes), quadros da câmera (pedido de modo com 24+ quadros e volta ao pedido antigo, quadros medidos pelo contador do vídeo, onde os quadros se perdem, trava e destrava da exposição, opção Manter 30 quadros com câmera falsa), salas e partida online completa com atraso, câmera do celular (pareamento, quedas, recarregar, segundo celular, sem conexão direta, versão, permissão, troca de câmera, com WebRTC simulado; câmera externa e câmera salva que sumiu no `CameraManager`), e armazenamento.
