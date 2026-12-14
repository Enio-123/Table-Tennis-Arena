# Table Tennis Arena

Simulador de tênis de mesa 3D no navegador, em primeira pessoa, controlado pela webcam e por uma **raquete de verdade** (sem sensores). Física com efeito (Magnus), regras oficiais da ITTF, IA que aprende o seu jogo, salas privadas 1 contra 1 por código e relatório depois de cada partida.

**Jogar:** https://enio-123.github.io/Table-Tennis-Arena/

## O que precisa

- Computador com Chrome ou Edge atualizados (WebGL 2 e WebAssembly).
- Webcam (720p a 30 quadros por segundo é o mínimo recomendado) **ou o celular como câmera**, pelo QR code do próprio jogo (veja abaixo).
- Raquete de verdade. A detecção segue principalmente a sua mão; a cor das borrachas (normalmente vermelha e preta) é uma pista extra e é aprendida na calibração, sem trocar de roupa.
- Espaço de uns 2 m na frente da câmera e boa luz vindo da frente.

Sem câmera dá para jogar tudo no **mouse** (o toque é assistido e isso aparece no relatório).

## Como jogar com a câmera

1. Menu > **Calibração** (12 passos, uns 2 minutos). Ela mede a câmera, a luz, o seu enquadramento, a sua distância, qual mão segura a raquete, as cores das duas faces (o detector de cor é treinado com o seu quarto: não precisa esconder a raquete nem trocar de roupa), o tamanho da raquete e a sua pegada, a sua área de jogo e a altura da mesa, e termina com um teste de golpes no ar. Passos obrigatórios só aprovam com medidas reais; a cor nunca reprova sozinha, porque a raquete também é seguida pela mão.
2. Menu > **Jogar** (ou **Treino**) > Controle: **Câmera + raquete**. Em **Raquete pela câmera**, o padrão é **2D estável** (veja abaixo).
3. A raquete começa no meio da linha de fundo, fora da mesa. Segure a raquete parada na sua frente por meio segundo: essa posição vira o meio da linha e a partida começa (tecla **C** ou **Centralizar raquete** na pausa centraliza de novo). Para frente ela para antes da linha branca e nunca entra na mesa.
4. A raquete virtual segue a sua, com o atraso da câmera (~0,1 s): bata um pouquinho antes. A raquete que aparece é a que bate na bola. Raquete translúcida = rastreamento fraco naquele instante, ela não bate.
5. **Saque:** jogue a bola para cima com a mão livre (ou aperte espaço) e bata na descida.
6. O canto da tela mostra câmera, corpo e raquete (verde/amarelo/vermelho) e avisa quando o rastreamento falha. O indicador da câmera mostra os quadros que ela entrega de verdade e, quando ela entrega menos do que promete, os dois números ("Câmera 15 de 30 fps": quase sempre pouca luz; a opção **Manter 30 quadros com pouca luz**, ligada por padrão, tenta resolver sozinha travando a exposição e desfaz se não ajudar). A tecla F3 mostra os detalhes (modo da câmera, quadros que chegam, análise). A miniatura da câmera pode ser desligada em Configurações.

### Celular como câmera (1.5)

1. Configurações > **Câmera** > **Celular (QR code, pelo Wi-Fi)**, ou o botão **Usar o celular como câmera** embaixo da imagem na calibração. Sem webcam, a calibração já oferece o celular.
2. O PC mostra um QR code. Abra no celular (câmera do celular ou leitor de QR): abre a página da câmera, que não baixa o jogo 3D. Toque em **Ligar câmera** e permita a câmera.
3. O vídeo vai **direto do celular para o PC** pelo Wi-Fi (WebRTC, como o VDO.Ninja). O servidor das salas só apresenta os dois aparelhos; o vídeo não passa por ele. Celular e PC precisam estar no mesmo Wi-Fi.
4. Deite o celular de lado, firme, a uns 2 m de você, mostrando você da cintura para cima e o espaço da raquete. Câmera de trás e luz na sua frente dão a melhor imagem.
5. Faça a calibração com o celular (a cor da raquete muda de uma câmera para outra).
6. O celular continua ligado entre a calibração e as partidas, sem parear de novo. Se a conexão cair, o jogo mostra o motivo e volta sozinho quando o celular reconectar. Escolher uma webcam nas Configurações desliga a câmera do celular (ele recebe o aviso). O celular mostra a resolução e os quadros que está mandando de verdade, e o indicador da partida mostra "Celular N fps".

Apps de webcam do celular (Motorola Smart Connect, "Usar como câmera conectada" do Windows 11, DroidCam) também funcionam: eles aparecem como webcam na lista de câmeras. Se a câmera salva não estiver ligada, o jogo abre a câmera padrão do sistema e avisa na calibração, em vez de dizer que não há câmera.

### 2D estável (padrão desde a 1.3) ou 3D

- **2D estável:** a raquete do jogo segue a sua raquete **na tela**, para os lados e para cima, como o mouse: é o que uma webcam mede bem. A profundidade é automática (logo antes do limite) e o ângulo também (a face virada para a mesa é a cor que a câmera vê; o giro vem do cabo). A força e o efeito vêm do seu movimento medido: subindo rápido = topspin, descendo = backspin, para o lado = efeito lateral, parado = bloqueio. O toque acontece quando a bola passa pela raquete (com uma margem parecida com a do mouse) e a direção da devolução é assistida; isso aparece no HUD e no relatório. Funciona jogando perto da câmera, sem o quadril na imagem, e com webcam de 15 quadros por segundo. Desde a 1.4 o jogo desenha a raquete entre os quadros da câmera (quadros intermediários) para ela não andar em degraus; em Configurações > **Movimento da raquete** dá para escolher Equilibrado (padrão), Liso ou Menor atraso.
- **3D (experimental):** tenta medir também a distância e a inclinação da raquete e deixa a física decidir a saída. Uma webcam erra muito nessas duas medidas, então use só com boa luz, corpo inteiro na imagem e câmera de 30 quadros por segundo.

A **assistência** (Configurações) é opcional. No 2D ela deixa a devolução mais precisa; no 3D aumenta a tolerância do toque e corrige a direção. Todo toque assistido fica marcado no HUD e no relatório.

## Controles

| Ação | Mouse | Câmera |
|---|---|---|
| Mover a raquete | mover o mouse | mover a raquete real |
| Sacar | clique (lança) e mover para bater | gesto da mão livre ou espaço |
| Pausar | Esc | Esc |
| Centralizar a raquete | - | C (ou "Centralizar raquete" na pausa) |
| Monitor de desempenho | F3 | F3 |

## Modos

- **Jogar** contra a IA: Iniciante, Intermediário, Avançado, Profissional; melhor de 1, 3, 5 ou 7.
- **Treino:** máquina de bolas (efeito, velocidade, colocação), treino de saque e rally livre.
- **Salas privadas:** crie uma sala, mande o código de 5 letras para um amigo e joguem 1 contra 1.
- **Histórico** e **Estatísticas** com números reais das suas partidas (salvos só no seu navegador).

## Salas privadas (online)

- A sala é um canal do **Supabase Realtime** (broadcast, sem banco de dados). Ele faz o pareamento, troca os dados de conexão e serve de **relé** quando a conexão direta não sai.
- A partida tenta primeiro uma conexão direta **WebRTC** entre os navegadores. Se em 6 segundos não houver caminho direto, tudo passa pelo servidor. O canto da tela mostra "Direto" ou "Servidor" e o ping.
- Cada lado simula a partida inteira. Quem recebe a bola decide o ponto; o outro espera a confirmação (com volta no tempo quando um toque chega atrasado).
- O resultado final é conferido pelos dois jogadores por um código de verificação enviado pela conexão direta **e** pelo servidor. O relatório mostra "Resultado confirmado pelos dois jogadores" ou avisa que não foi confirmado.

## Parâmetros de teste na URL

- `?visao=cpu`: força a visão computacional no processador (o padrão escolhe sozinho entre placa de vídeo e processador pelo tempo medido).
- `?sinal=local`: salas e câmera do celular só entre abas do mesmo navegador (para testar sem internet).
- `?celular=CÓDIGO`: página da câmera do celular (é o endereço que o QR code abre).
- `?copia=canvas` ou `?copia=direto`: fixa o jeito de copiar os quadros da câmera para a análise. Sem isso o jogo decide sozinho: se a análise enxergar a imagem escura, testa copiar pelo canvas (o mesmo caminho da imagem da tela) e fica com ele se a análise passar a enxergar a imagem. Algumas câmeras virtuais (apps de webcam do celular) precisam disso.

## Desenvolvimento

```
npm install
npm run dev        # desenvolvimento em http://localhost:5173
npm test           # testes (Vitest)
npm run build      # versão final em dist/ (o GitHub Actions publica no Pages a cada push na main)
```

TypeScript + Three.js + MediaPipe Tasks Vision (pose + mãos, em Web Worker) + Vite. Os modelos e o wasm do MediaPipe são servidos pelo próprio site (`public/mediapipe`).

Arquitetura e desvios do plano original: [docs/ARQUITETURA.md](docs/ARQUITETURA.md). Limitações físicas da câmera: [docs/LIMITACOES.md](docs/LIMITACOES.md).

## Créditos

- Atleta 3D gerado com MakeHuman / MPFB 2 no Blender (MakeHuman system assets, CC0).
- Bermuda "elvs male trouser short 1" por **Elvaerwyn**, licença CC-BY 4.0.
- Tênis "punkduck tennis shoes" por **punkduck**, licença CC-BY 4.0.
- Fonte Saira Semi Condensed (SIL Open Font License, `public/fonts/OFL.txt`).
- Three.js (MIT), MediaPipe Tasks Vision (Apache 2.0), qrcode-generator por Kazuhiko Arase (MIT).
