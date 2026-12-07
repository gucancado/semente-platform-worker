// Valida a sessao Google do bot SEM tocar no perfil mestre: copia (mesmo filtro do
// capture-bridge) para um dir efemero, sobe o browser com os mesmos args do modo
// autenticado e roda validateLoggedIn. Sai 0 = sessao viva, 1 = caiu.
import { createRequire } from 'node:module';
import { cpSync, existsSync } from 'node:fs';
const require = createRequire('/app/core/meetings/modules/remote-browser/dist/');
const rb = require('/app/core/meetings/modules/remote-browser/dist/index.js');

const master = process.env.VEXA_LOCAL_PROFILE_DIR || '/opt/vexa-profile';
if (!existsSync(master)) { console.log('SEM_PERFIL'); process.exit(1); }

const dataDir = rb.makeEphemeralProfileDir();
cpSync(master, dataDir, {
  recursive: true, force: true,
  filter: (src) => {
    const b = src.split('/').pop() || '';
    return !b.startsWith('Singleton') && !b.includes('Cache') && b !== 'Crashpad';
  },
});
rb.cleanStaleLocks(dataDir);

// Sessao viva = a navegacao TERMINA na pagina logada da conta. Deny-list nao
// funciona aqui: em 22/08 bloqueamos accounts.google.com/*signin* e em 04/09 o
// Google mandou a sessao morta pra www.google.com/account/about/ (pagina publica
// institucional), que nao casava com nada e passou como OK — a MESMA falha, com
// URL nova. Allow-list: se nao terminou em myaccount.google.com, e falha.

let ok = false, detalhe = '';
const { context, page } = await rb.launchPersistentBrowser({ dataDir, args: rb.getAuthenticatedBrowserArgs() });
try {
  const st = await rb.validateLoggedIn(page, 'google');
  ok = !!st.loggedIn; detalhe = st.detail || '';

  // Guard BeeAds (allow-list): validateLoggedIn decide por `signedOut=false` + `authCookie=true`,
  // e cookie vivo NAO e sessao viva. Foi assim que a queda de 21/08/2026 passou batido
  // — devolveu loggedIn=true com url=.../v3/signin/confirmidentifier (tela "Verify it's
  // you"), o guard reprovou em aberto, a sentinela nao caiu, ninguem foi avisado e o bot
  // ficou 5 tentativas parado numa tela sem botao de entrar. Validar por DESTINO, nao
  // por artefato: se paramos numa tela de re-auth, e falha, ponto.
  const destinoOk = /url=https:\/\/myaccount\.google\.com/i.test(detalhe);
  if (ok && !destinoOk) {
    ok = false;
    detalhe = `destino inesperado (sessao morta; esperado myaccount.google.com) — ${detalhe}`;
  }

  // Duas contas (07/12/2026): logar a reserva com o e-mail da principal passaria em tudo
  // acima e a reserva cairia junto com ela. A pagina traz o e-mail logado; so reprova se
  // achar OUTRO (pagina sem e-mail nenhum = layout mudou, nao e sessao morta).
  const esperado = (process.env.EXPECTED_EMAIL || '').toLowerCase();
  if (ok && esperado) {
    const achados = [...new Set(((await page.content()).match(/[\w.+-]+(?:@|\\u0040|&#64;)beeads\.com\.br/gi) || [])
      .map((m) => m.toLowerCase().replace(/\\u0040|&#64;/, '@')))];
    if (achados.length && !achados.includes(esperado)) {
      ok = false;
      detalhe = `conta errada (esperada ${esperado}, logada ${achados.join(',')}) — ${detalhe}`;
    } else detalhe += ` conta=${achados.length ? esperado : 'nao lida'}`;
  }
} catch (e) {
  detalhe = String(e && e.message || e);
} finally {
  await context.close().catch(() => {});
  rb.removeProfileDir(dataDir);
}
console.log(ok ? `OK ${detalhe}` : `FALHOU ${detalhe}`);
process.exit(ok ? 0 : 1);
