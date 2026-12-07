-- 081: conta reserva (B) do bot de reuniões.
--
-- Por quê: a sessão Google da conta única caiu 9 vezes entre 08 e 12/2026, e caída
-- o bot só entra se alguém admitir o convidado. Com a reserva a ordem é A -> B ->
-- convidado (ops/vexa/vexa-bot-launch). As duas NÃO coletam juntas.
-- id 1 = conta A, id 2 = conta B. A B nasce desconectada (ainda sem login), que é o
-- que faz o Painel tático oferecer a tela de login dela.

ALTER TABLE meeting_bot_session DROP CONSTRAINT IF EXISTS meeting_bot_session_id_check;
ALTER TABLE meeting_bot_session ADD CONSTRAINT meeting_bot_session_id_check CHECK (id IN (1, 2));
INSERT INTO meeting_bot_session (id, account, state, detail)
VALUES (2, 'saldo@beeads.com.br', 'disconnected', 'aguardando o primeiro login')
ON CONFLICT (id) DO NOTHING;
