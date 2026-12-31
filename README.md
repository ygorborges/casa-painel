# Casa

Painel web da casa sobre o Home Assistant: luzes (brilho, tom, cor, efeitos), estores (posição) e tomadas/esquentador (com consumo), agrupados por divisão, com resumo e ações rápidas.

## Como funciona

`server.py` (aiohttp) serve a app em `static/` e encaminha todo o resto para o Home Assistant (`http://homeassistant.local`), incluindo o WebSocket da API e as páginas de login. O navegador fala só com este servidor, por isso:

- o login é o do próprio Home Assistant (uma vez por aparelho; o token fica no navegador e renova-se sozinho);
- não há token no código nem configuração de CORS no HA;
- a lista de aparelhos vem dos registos do HA (áreas, dispositivos, entidades): um aparelho novo aparece sozinho na divisão certa.

## Correr

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe server.py
```

Abrir `http://<ip-desta-máquina>:8440`. Variáveis opcionais: `CASA_HA_URL` (padrão `http://homeassistant.local`) e `CASA_PORT` (padrão `8440`).

Modo demonstração, sem login: `http://localhost:8440/?demo`. Usa `static/demo.json` (retrato da casa, fora do git) e simula os comandos.

## Resumo e ações rápidas

- Os chips do topo (luzes, estores, tomadas) abrem a lista completa do grupo, com estado, consumo e divisão.
- Ações rápidas: acender e apagar todas as luzes, cor/tom/brilho de todas, abrir e fechar os estores.
- Consumo agora e de hoje (kWh e custo) vêm do painel de Energia do HA. As luzes sem medição usam uma estimativa pela potência nominal e pelo brilho.

- As pílulas do cabeçalho abrem os outros sites da casa na mesma máquina: Casa em Dia (porta 8420) e Ofertas (8450).
- `GET /_casa/api/energy?month=AAAA-MM` (`energy.py`, com token do HA) devolve o total de um mês, igual ao da folha Consumo. É o que o Casa em Dia mostra ao lado da conta de energia.

## No painel de cada aparelho

- **Bloquear estado**: esta app recusa ligar, desligar ou ajustar o aparelho; as ações rápidas passam por cima dele. Não impede a Alexa, o próprio Home Assistant nem o botão físico.
- **Equipamento crítico**: fica bloqueado e só se desbloqueia escrevendo `desbloquear`. A regra é aplicada no servidor (403 sem a palavra; não deixa de ser crítico enquanto está bloqueado).
- **É uma luz** (tomadas): um candeeiro numa tomada passa a contar como luz e entra em acender/apagar todas as luzes, sem brilho nem cor.
- **Temporizador**: ligar/desligar (ou abrir/fechar) daqui a X minutos ou a uma hora, até 7 dias. Corre neste servidor, com a app fechada, usando o token de longa duração em `HA_TOKEN` (variável de ambiente). Um temporizador de um aparelho bloqueado é ignorado; se o servidor esteve desligado e ele passou há mais de 15 min, não corre.

Ficam em `data/estado.json` (fora do git), valendo para todos os aparelhos. API: `GET /_casa/api/state`, `POST /_casa/api/locks`, `POST /_casa/api/critical`, `POST /_casa/api/as-light`, `POST /_casa/api/timers`, `DELETE /_casa/api/timers/<id>`, todas exigindo um token válido do HA (conferido no próprio HA).

## Música na Alexa e na TV

- `music.py`; precisa da integração Alexa Devices. A busca usa o catálogo público do Deezer e quem toca é a Alexa, no serviço de música predefinido da conta.
- **Mais pedidas**: conta uma música quando foi pedida, por voz ou pelo painel, e começou mesmo a tocar; as que uma rádio ou playlist escolhe não contam. Na primeira vez, importa o que o Home Assistant ainda guarda (cerca de 10 dias). O título e o artista das músicas pedidas vão ao Deezer para encontrar a capa.
- **Fila**: a integração não dá acesso à fila da Alexa, por isso o servidor segue a posição da música e pede a seguinte um pouco antes de a atual acabar, mesmo com a app fechada. "Alexa, próxima" também avança a fila. Depois de 30 min sem música, a fila para até alguém tocar em "Tocar a fila".
- **TV** (`tv_youtube.py`): com uma TV VIDAA ligada (integração do Home Assistant), ela aparece ao lado dos Echo na folha Música e toca pela app do YouTube. O painel escolhe o vídeo que melhor corresponde ao título, ao artista e à duração. Sem mais nada, já dá para pedir músicas.
  - Para ter pausa, saltar, posição e fila, liga-se uma vez a app ao painel: na TV, YouTube → Definições → Ligar com código da TV, e escreve-se o código na folha Música. A chave fica em `data/tv_youtube.json` (fora do git) e apaga-se em "Desligar do painel".
  - É a ligação que o telemóvel usa para comandar o YouTube da TV. Não é uma API oficial: pode deixar de funcionar. Pode haver anúncios.
  - A Alexa que vem dentro da TV não entra na lista: recusa os serviços de música.
  - Testes: `python -m unittest test_tv_youtube`.
- Tudo fica em `data/musica.json`.

Com uma música a tocar, em pausa ou na fila, tocar noutra pergunta se é para tocar já, pôr no topo ou pôr no fim.

**Luzes com a música** (`music_lights.py`): um interruptor na folha Música e no cartão. Enquanto a Alexa toca, as luzes escolhidas passam devagar pelas cores da capa e as luminárias Govee H6076 reagem ao som com o microfone delas (pela rede local, com o Controlo LAN ligado na app Govee; os comandos não são oficiais, ver [ha-govee-lan-music](https://github.com/mikefdy/ha-govee-lan-music)). No fim, as luzes voltam ao que estavam. Mudar uma luz à mão tira-a da música até à próxima vez.

## Modo cinema

`cinema.py`: apaga as luzes da sala e fecha o estore; ao sair, repõe luzes, cores e posição. À noite o estore fica fechado e, com chuva, quem o reabre é a automação da chuva. Procura a área "Sala de Estar" (ou "Sala") do Home Assistant; aparelhos bloqueados ficam de fora.

Automático com o Plex: com a integração oficial do Plex no Home Assistant, liga quando um vídeo começa na TV, acende de leve na pausa e repõe a sala 30 s depois do fim. `binary_sensor.tv_ligada`, se existir, evita que um vídeo no telemóvel conte.

Com a integração [VIDAA Smart TV](https://github.com/stevene1919/vidaa) aparece um cartão da televisão, que se recolhe: cinema, som, volume e fontes favoritas ("Todas" mostra o resto e escolhe as favoritas, guardadas no servidor).

Com `binary_sensor.avisos_em_silencio` ligado no Home Assistant, os avisos não são falados pela Alexa.

## Chuva

- Por baixo da saudação, uma frase com a chuva das próximas horas ("Chuva leve até às 17h", "Sem chuva nas próximas 12 horas"). Tocar nela, ou no tempo, abre a folha **Tempo**.
- **Tempo**: 7 dias, intensidade da chuva hora a hora (leve < 2,5 mm/h, moderada < 7,6, forte a partir daí) e a probabilidade de chuva; tocar numa barra mostra essa hora.
- Previsão do [Open-Meteo](https://open-meteo.com) (`rain.py`), para as coordenadas da casa configuradas no HA arredondadas a 2 casas decimais (~1 km), renovada a cada 10 min. API: `GET /_casa/api/rain`.
- **Fechar estores com chuva** (desligado por padrão; `POST /_casa/api/rain-settings`): quando a chuva do quarto de hora atual ou do seguinte chega ao nível escolhido (moderada ou forte), fecha os estores abertos, acende as luzes apagadas das mesmas divisões (incluindo tomadas marcadas como luz) e anuncia pela Alexa (primeira entidade `notify.*_anunciar`): "Fechando janelas devido a mau tempo". Quando a chuva passa (menos de 0,3 mm/h na hora seguinte, e pelo menos 30 min depois de fechar) e o sol ainda está acima do horizonte, reabre os estores que fechou e apaga as luzes que acendeu. Se passar já de noite, fica tudo como está. Aparelhos bloqueados nunca são mexidos. Um Echo em "Não perturbe" pode não dizer o aviso.

## IP das tomadas TP-Link

`tapo_ip.py` vigia as entradas TP-Link do HA e, se uma tomada mudou de IP (o router baralha os endereços depois de uma falta de luz), tenta corrigir o host pelo MAC (tabela ARP). Nas versões recentes do HA o "Reconfigurar" pede as credenciais TP-Link; nesse caso o fluxo é cancelado e fica só um aviso no log, e quem corrige é a descoberta do próprio HA. Reservar o IP de cada tomada no router evita o problema.

## Cache

Os ficheiros da app vão com `?v=<versão>` no endereço (a versão muda quando um ficheiro muda) e `Cache-Control: no-cache`, para uma versão nova aparecer logo, inclusive num atalho do ecrã inicial do iPhone.

## Licença

[PolyForm Noncommercial 1.0.0](LICENSE): uso não comercial.
