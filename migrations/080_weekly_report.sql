-- Relatório semanal por WhatsApp: um relatório por (workspace, semana) e uma linha
-- de entrega por (telefone, semana). A semana é a segunda-feira (dia civil de SP).
-- O toque no botão faz claim atômico em weekly_report_deliveries.clicked_at, que é
-- o que torna o envio idempotente.
CREATE TABLE IF NOT EXISTS weekly_reports (
  workspace_id  TEXT NOT NULL,
  week_start    DATE NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  client_name   TEXT,
  message_text  TEXT,
  checks        JSONB NOT NULL DEFAULT '[]',
  sources       JSONB,
  provider      TEXT,
  model         TEXT,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  cost_usd      NUMERIC,
  error         TEXT,
  generated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, week_start)
);

CREATE TABLE IF NOT EXISTS weekly_report_deliveries (
  phone           TEXT NOT NULL,
  week_start      DATE NOT NULL,
  invite_wamid    TEXT,
  invite_sent_at  TIMESTAMPTZ,
  invite_error    TEXT,
  clicked_at      TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ,
  sent_count      INTEGER,
  error           TEXT,
  PRIMARY KEY (phone, week_start)
);

-- Tentativas de convite (o poller para depois de 3 falhas na semana).
ALTER TABLE weekly_report_deliveries ADD COLUMN IF NOT EXISTS invite_attempts INTEGER NOT NULL DEFAULT 0;
