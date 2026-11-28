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

## No painel de cada aparelho

- **Bloquear estado**: esta app recusa ligar, desligar ou ajustar o aparelho; as ações rápidas passam por cima dele. Não impede a Alexa, o próprio Home Assistant nem o botão físico.
- **Equipamento crítico**: fica bloqueado e só se desbloqueia escrevendo `desbloquear`. A regra é aplicada no servidor (403 sem a palavra; não deixa de ser crítico enquanto está bloqueado).
- **É uma luz** (tomadas): um candeeiro numa tomada passa a contar como luz e entra em acender/apagar todas as luzes, sem brilho nem cor.
- **Temporizador**: ligar/desligar (ou abrir/fechar) daqui a X minutos ou a uma hora, até 7 dias. Corre neste servidor, com a app fechada, usando o token de longa duração em `HA_TOKEN` (variável de ambiente). Um temporizador de um aparelho bloqueado é ignorado; se o servidor esteve desligado e ele passou há mais de 15 min, não corre.

Ficam em `data/estado.json` (fora do git), valendo para todos os aparelhos. API: `GET /_casa/api/state`, `POST /_casa/api/locks`, `POST /_casa/api/critical`, `POST /_casa/api/as-light`, `POST /_casa/api/timers`, `DELETE /_casa/api/timers/<id>`, todas exigindo um token válido do HA (conferido no próprio HA).

## IP das tomadas TP-Link

`tapo_ip.py` vigia as entradas TP-Link do HA e, se uma tomada mudou de IP (o router baralha os endereços depois de uma falta de luz), tenta corrigir o host pelo MAC (tabela ARP). Nas versões recentes do HA o "Reconfigurar" pede as credenciais TP-Link; nesse caso o fluxo é cancelado e fica só um aviso no log, e quem corrige é a descoberta do próprio HA. Reservar o IP de cada tomada no router evita o problema.

## Cache

Os ficheiros da app vão com `?v=<versão>` no endereço (a versão muda quando um ficheiro muda) e `Cache-Control: no-cache`, para uma versão nova aparecer logo, inclusive num atalho do ecrã inicial do iPhone.

## Licença

[PolyForm Noncommercial 1.0.0](LICENSE): uso não comercial.
