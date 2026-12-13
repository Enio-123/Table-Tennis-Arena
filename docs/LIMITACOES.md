# Limitações físicas e técnicas

O prompt pede para documentar tudo que depende da câmera. Esta é a lista honesta do que a versão atual consegue e não consegue medir.

## Câmera e rastreamento

1. **Profundidade estimada, não medida.** Uma webcam vê em 2D. A distância do corpo vem da largura dos ombros (calibrada pela sua altura) e a da raquete vem do tamanho aparente da mancha de cor da borracha. Erros de alguns centímetros na profundidade são normais, por isso o toque tem uma tolerância mínima de 2 cm e a calibração mede a sua distância real.
2. **Campo de visão assumido.** A conversão de pixels para metros usa o campo de visão horizontal típico de webcam (62°). Como a escala lateral é presa à largura dos seus ombros medida na calibração, uma câmera diferente quase não muda os movimentos para os lados e para cima; ela muda principalmente a profundidade (frente e trás). Câmeras grande-angulares ou com zoom forte ficam menos precisas nesse eixo. (O "Campo de visão" das Configurações é o da câmera do jogo, não o da webcam.)
3. **30 quadros por segundo borram golpes rápidos.** Acima de uns 10 m/s a raquete cruza boa parte da imagem entre dois quadros. O jogo compensa o atraso prevendo a pose (velocidade medida + atraso da análise) e interpola entre amostras a 240 Hz, mas o instante exato do contato num golpe muito rápido é uma estimativa.
4. **Atraso.** Câmera + análise somam tipicamente 60 a 120 ms. Amostras com mais de 120 ms de idade **não podem bater na bola** (o toque é recusado em vez de inventado).
5. **Computadores lentos.** A visão roda em Web Worker na placa de vídeo; se ela demorar mais de 120 ms por quadro, o jogo troca sozinho para o processador. Com menos de 12 análises por segundo a calibração reprova a câmera e diz o motivo.
6. **Cor da raquete.** A raquete é achada pela cor da borracha (vermelha e preta) perto da mão detectada. Roupas ou fundo da mesma cor confundem a detecção; a calibração mede isso (passo das faces) e avisa. O preto é a cor mais difícil: com pouca luz ele se mistura com sombras.
7. **Luz.** Pouca luz aumenta o borrão e o ruído da cor. Luz atrás do jogador (janela) escurece a raquete.
8. **Uma pessoa por vez.** O rastreamento segue só o primeiro corpo detectado.
9. **Mãos cobertas.** Se a mão que segura a raquete sumir, a posição vem do antebraço (cotovelo e punho) com confiança menor; abaixo de 35% de confiança o toque não vale e o HUD avisa.
10. **Comparação com VR.** Jogos com controles de VR medem a raquete centenas de vezes por segundo com sensores. Por webcam a precisão é menor por natureza; o jogo mostra no relatório o que foi medido e o que foi estimado.

## Online

11. **Sem servidor de jogo próprio.** O site é estático (GitHub Pages). As salas usam o Supabase Realtime (broadcast) para pareamento, relé e confirmação do resultado. Não existe um servidor que simula a partida: cada navegador simula e os dois conferem o resultado.
12. **Latência alta piora o jogo.** Acima de uns 150 ms de ping, toques do adversário chegam atrasados e a bola "volta no tempo" até 0,5 s para corrigir. Pelo relé do servidor os dados vão a 10 poses por segundo (direto: 30).
13. **Limites do plano gratuito do Supabase:** 100 mensagens por segundo no projeto e 2 milhões por mês. A conexão direta não gasta mensagens; o relé gasta.
14. **Testado em laboratório.** Os testes automáticos cobrem salas, conexão direta e relé com atraso e perda simulados, e duas abas do mesmo navegador. A conexão real pela internet (outra casa, outro roteador) precisa ser testada por jogadores de verdade.

## Desvios do plano original do prompt

- **OpenCV** não foi usado: a segmentação de cor da raquete foi escrita em TypeScript (mais leve, sem baixar 8 MB de wasm extra).
- **Rapier** não foi usado: a física da bola precisa de arrasto, Magnus e contato com efeito, que um motor genérico não traz prontos; o motor próprio (RK4, 240 Hz) tem testes de cada fenômeno.
- **Socket.IO** precisa de um servidor Node rodando o tempo todo; com hospedagem estática ele foi trocado por Supabase Realtime + WebRTC.
