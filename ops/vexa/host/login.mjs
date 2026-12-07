// Provisiona a sessao Google do bot: abre o browser no Xvfb (:99, visivel por VNC),
// espera o humano logar e fecha o contexto (o fechamento e o que FAZ O FLUSH do
// perfil pro disco).
//
// A sentinela NAO e escrita aqui de proposito. Quem arma e o armar.sh, depois de
// validar o perfil JA PERSISTIDO com a regra allow-list — "confirmed logged in"
// diz respeito a sessao viva no browser, nao ao que sobrou em disco.
//
// 08/09/2026: `keepOpenMs` REMOVIDO. Na lib, `await page.waitForTimeout(keepOpenMs)`
// vem ANTES do `context.close()`; se o humano fecha a janela do Chrome nesses 5s, o
// waitForTimeout LANCA e o close — comentado na propria lib como "flush the persistent
// profile to disk" — nunca roda. Resultado: log dizendo "confirmed logged in" e perfil
// sem sessao nenhuma. Sem keepOpenMs o close vem imediatamente apos a confirmacao.
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
const require = createRequire('/app/core/meetings/modules/remote-browser/dist/');
const { provisionLogin } = require('/app/core/meetings/modules/remote-browser/dist/index.js');

const profileDir = process.env.VEXA_LOCAL_PROFILE_DIR || '/opt/vexa-profile';
const sentinela = `${profileDir}/.beeads-logged-in`;
rmSync(sentinela, { force: true });   // toda tentativa comeca desarmada

// E-mail ja preenchido (conta reserva, perfil novo): evita logar com a conta errada.
const email = process.env.LOGIN_EMAIL;
const loginUrl = email
  ? `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(email)}&continue=${encodeURIComponent('https://myaccount.google.com/')}`
  : undefined;

const minutos = Number(process.env.LOGIN_TIMEOUT_MIN || 15);
console.log(`[login] perfil: ${profileDir}`);
console.log(`[login] abra http://localhost:6080/vnc.html e faca login — ${minutos} min de janela`);
console.log('[login] NAO feche a janela do Chrome: o script fecha sozinho e e o fechamento que grava a sessao no disco');

let status = { loggedIn: false, detail: 'provisionLogin nao retornou' };
try {
  status = await provisionLogin({
    platform: 'google',
    profileDir,
    loginUrl,
    timeoutMs: minutos * 60 * 1000,
    pollMs: 3000,
  });
} catch (e) {
  console.log('[login] provisionLogin lancou:', String((e && e.message) || e));
}

console.log('[login] resultado:', JSON.stringify(status));
console.log('[login] o armar.sh decide a sentinela validando o perfil em disco');
process.exit(status.loggedIn ? 0 : 1);
