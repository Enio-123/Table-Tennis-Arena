# Limitações físicas e técnicas

O prompt pede para documentar tudo que depende da câmera. Esta é a lista honesta do que a versão atual consegue e não consegue medir.

## Câmera e rastreamento

1. **Profundidade estimada, não medida.** Uma webcam vê em 2D. A distância do corpo vem da largura dos ombros (calibrada pela sua altura) e a da raquete vem do punho (profundidade do MediaPipe Pose) somado à pegada, e do tamanho aparente da borracha quando ela aparece. Nos testes com câmera sintética o tremido da raquete parada fica em ~1,3 cm de lado e de altura e ~3 cm na profundidade; por isso o toque tem uma tolerância mínima de 2 cm e a calibração mede a sua distância real.
2. **Campo de visão assumido.** A conversão de pixels para metros usa o campo de visão horizontal típico de webcam (62°). Como a escala lateral é presa à largura dos seus ombros medida na calibração, uma câmera diferente quase não muda os movimentos para os lados e para cima; ela muda principalmente a profundidade (frente e trás). Câmeras grande-angulares ou com zoom forte ficam menos precisas nesse eixo. (O "Campo de visão" das Configurações é o da câmera do jogo, não o da webcam.)
3. **30 quadros por segundo borram golpes rápidos.** Acima de uns 10 m/s a raquete cruza boa parte da imagem entre dois quadros. O centro da raquete passa por um filtro de Kalman de aceleração constante, que estima velocidade e aceleração e prevê a posição durante o atraso da análise (a versão 1.0 usava só um filtro de suavização e ficava ~20 cm para trás num golpe que acelera). Mesmo assim, num golpe muito rápido o instante exato do contato é uma estimativa: com 50 a 70 ms de atraso, o erro de lado/altura no toque fica entre 2 e 6 cm nos testes sintéticos, e a velocidade medida no toque costuma sair 20 a 40% menor que a real.
4. **Atraso.** Câmera + análise somam tipicamente 60 a 120 ms. Amostras com mais de 120 ms de idade **não podem bater na bola** (o toque é recusado em vez de inventado).
5. **Computadores lentos.** A visão roda em Web Worker na placa de vídeo com o modelo de corpo preciso (pose full). Se a placa demorar mais de 120 ms por quadro, o jogo troca sozinho para o processador; se a análise completa ainda passar de 55 ms, troca o modelo do corpo pelo leve (pose lite). A calibração mostra qual está em uso. `?visao=cpu` força o processador e `?corpo=leve` força o modelo leve. Com menos de 12 análises por segundo a calibração reprova a câmera e diz o motivo.
6. **Cor da raquete é só uma pista.** A raquete é achada principalmente pela mão: o MediaPipe Hands procura a mão num recorte ampliado em volta do punho (de longe ela fica pequena demais na imagem inteira) e a pegada aprendida na calibração diz onde fica o centro da lâmina. Sem a mão, valem os pontos da mão do MediaPipe Pose; sem eles, o antebraço (confiança baixa, sem toque). A cor da borracha refina a posição e diz qual face está virada para a câmera. O detector de cor é treinado na calibração com as suas imagens: aprende as duas borrachas e todo o resto (roupa, pele, parede) e sobe o limiar de cada face até o fundo confundir no máximo 0,3% dos pixels. Uma mancha só é aceita se estiver onde a mão diz que a lâmina está e tiver o tamanho certo; por isso roupa da mesma cor não vira raquete. Quando a sua roupa ou o fundo têm a mesma cor de uma borracha (camiseta preta é o caso mais comum), aquela face fica fraca no detector e o jogo usa mais a mão para ela; a calibração avisa, mas não reprova. O passo de esconder a raquete atrás das costas foi retirado na versão 1.1.
7. **Luz.** Pouca luz aumenta o borrão e o ruído da cor. Luz atrás do jogador (janela) escurece a raquete.
8. **Uma pessoa por vez.** O rastreamento segue só o primeiro corpo detectado.
9. **Mãos cobertas.** Se o MediaPipe Hands perder a mão, a posição vem dos pontos da mão do corpo (punho, indicador e mindinho do Pose, ~5 cm de erro típico) e, sem eles, do antebraço; só antebraço fica abaixo de 35% de confiança, o toque não vale e o HUD avisa. A pegada aprendida vale para o seu jeito de segurar: se mudar a pegada (por exemplo, para caneta), refaça o passo "Tamanho e pegada".

10. **Comparação com VR.** Jogos com controles de VR medem a raquete centenas de vezes por segundo com sensores. Por webcam a precisão é menor por natureza; o jogo mostra no relatório o que foi medido e o que foi estimado.

Os testes automáticos de rastreamento usam uma câmera sintética: pose, mão e borracha geradas a partir de uma raquete com posição conhecida, com ruído de pixel, a 30 quadros por segundo e com atraso. Neles, um "jogador perfeito" só com a mão (sem cor) toca 20 de 20 bolas da máquina e 18 de 20 só com os pontos da mão do corpo. Uma webcam real em um quarto real não roda dentro do ambiente de testes; isso precisa ser conferido jogando.

## Online

11. **Sem servidor de jogo próprio.** O site é estático (GitHub Pages). As salas usam o Supabase Realtime (broadcast) para pareamento, relé e confirmação do resultado. Não existe um servidor que simula a partida: cada navegador simula e os dois conferem o resultado.
12. **Latência alta piora o jogo.** Acima de uns 150 ms de ping, toques do adversário chegam atrasados e a bola "volta no tempo" até 0,5 s para corrigir. Pelo relé do servidor os dados vão a 10 poses por segundo (direto: 30).
13. **Limites do plano gratuito do Supabase:** 100 mensagens por segundo no projeto e 2 milhões por mês. A conexão direta não gasta mensagens; o relé gasta.
14. **Testado em laboratório.** Os testes automáticos cobrem salas, conexão direta e relé com atraso e perda simulados, e duas abas do mesmo navegador. A conexão real pela internet (outra casa, outro roteador) precisa ser testada por jogadores de verdade.

## Desvios do plano original do prompt

- **OpenCV** não foi usado: a segmentação de cor da raquete foi escrita em TypeScript (mais leve, sem baixar 8 MB de wasm extra).
- **Rapier** não foi usado: a física da bola precisa de arrasto, Magnus e contato com efeito, que um motor genérico não traz prontos; o motor próprio (RK4, 240 Hz) tem testes de cada fenômeno.
- **Socket.IO** precisa de um servidor Node rodando o tempo todo; com hospedagem estática ele foi trocado por Supabase Realtime + WebRTC.
