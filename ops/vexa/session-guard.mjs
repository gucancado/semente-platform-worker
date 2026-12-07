// Pré-carregamento do bot da Vexa (node --import). Percebe NA HORA que a sessão
// Google do bot caiu e desarma o modo autenticado. [PATCH BeeAds]
//
// Por quê: a sessão só era validada 1x/dia (check-session.sh, 08:00 BRT). Caindo
// no meio do dia, todo bot parava na tela "Verify it's you" e nenhuma reunião era
// gravada até a manhã seguinte (02/12/2026: Art Blue, Lupmed e FXN perdidas).
//
// Assinatura: bot autenticado + algum 401 no console da página + "No join button
// found". Medida em 1.061 logs (11/08–07/12/2026): 171 casos, todos dentro de uma
// queda confirmada, e nenhum bot autenticado entrou depois do primeiro. Só "No join
// button" NÃO serve (186 casos são sala fora do horário, "Join anyway"), e só 401
// também não (6 bots com 401 entraram normalmente).
//
// O que faz, nesta ordem e de forma SÍNCRONA (o bot sai ~1 s depois, e o worker
// precisa saber da queda antes de ler o status `failed` desta tentativa):
//   1. tira a sentinela DESTA conta -> o próximo bot vai pela outra, ou como convidado;
//   2. avisa o worker -> estado no painel, pedido do link de login e reenvio do bot.
//
// REGRA: nada aqui pode derrubar o bot. Tudo em try/catch, com tempo limite.
import { readFileSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const URL_ = process.env.BEEADS_SESSION_URL;
// Conta em uso (A, ou a reserva B), escolhida pelo vexa-bot-launch junto com o perfil.
const ACCOUNT = process.env.BEEADS_ACCOUNT === 'B' ? 'B' : 'A';
const TOKEN = process.env.BEEADS_SPEAKER_TOKEN;
const DIR = process.env.VEXA_LOCAL_PROFILE_DIR || '/opt/vexa-profile';
const SENTINELA = join(DIR, '.beeads-logged-in');

const read = () => { try { return readFileSync(SENTINELA, 'utf8'); } catch { return null; } };

let cfg = {};
try { cfg = JSON.parse(process.env.VEXA_BOT_CONFIG || process.env.BOT_CONFIG || '{}'); } catch { /* sem config */ }

if (cfg.authenticated === true) {
  // Conteúdo = carimbo do login. Se mudou, alguém refez o login durante esta
  // tentativa: a sessão que caiu é a antiga, e a nova não pode ser desarmada.
  const armedWith = read();
  let saw401 = false;
  let done = false;

  const onDead = () => {
    done = true;
    const current = read();
    if (current !== null && current !== armedWith) return;
    let disarmed = false;
    if (current !== null) {
      try { renameSync(SENTINELA, `${SENTINELA}.expirada`); disarmed = true; } catch { /* outro bot desarmou antes */ }
    }
    let sent = 'sem url/token';
    if (URL_ && TOKEN) {
      const code = `fetch(process.env.U,{method:'POST',headers:{'content-type':'application/json','x-speaker-token':process.env.T},body:process.env.B,signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`;
      const r = spawnSync(process.execPath, ['-e', code], {
        timeout: 7000, stdio: 'ignore',
        env: {
          PATH: process.env.PATH, U: URL_, T: TOKEN,
          B: JSON.stringify({ meeting_id: Number(cfg.meeting_id ?? cfg.meetingId) || null, disarmed, account: ACCOUNT }),
        },
      });
      sent = r.status === 0 ? 'ok' : 'falhou';
    }
    console.log(`[beeads] sessao Google caiu: conta=${ACCOUNT} desarmada=${disarmed} aviso=${sent}`);
  };

  const inspect = (chunk) => {
    if (done) return;
    const s = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
    if (!saw401 && s.includes('[page-console:error]') && s.includes('status of 401')) saw401 = true;
    if (saw401 && s.includes('No join button found')) onDead();
  };

  const orig = process.stdout.write;
  process.stdout.write = function (chunk) {
    const ret = orig.apply(this, arguments);
    try { inspect(chunk); } catch { /* ignora */ }
    return ret;
  };
}
