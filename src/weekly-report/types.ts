// Contrato com o painel. Produtor: beeads-central-de-dados web/src/lib/weekly-report-numbers.ts
// (GET /api/internal/weekly-report/:workspaceId). Manter idêntico dos dois lados.

export type ConvCfg = { label: string; actionType: string; campaignNameContains?: string };
export type ReportConfig = {
  contactName?: string;
  meta?: { conversions: ConvCfg[]; ecommerce?: boolean; showAddToCart?: boolean };
  google?: { conversions: ConvCfg[]; ecommerce?: boolean };
  pinterest?: { conversions: ConvCfg[]; ecommerce?: boolean }; // ausente = padrão do catálogo, decidido no painel
  sumSiteContactAndConversations?: boolean; // só NeuroImpulse
};
export type ConvValue = { label: string; actionType: string; value: number; spendBasis: number };
export type PlatformWeek = {
  spend: number;
  impressions: number;
  clicks: number;
  reach: number | null;
  linkClicks: number | null;
  conversions: ConvValue[];
  messagingConversations: number | null; // Meta: onsite_conversion.messaging_conversation_started_7d
  addToCart: number | null;
  purchases: number | null;
  revenue: number | null;
  saves?: number | null; // Pinterest: salvamentos de Pin
  videoViews?: number | null; // Pinterest: visualizações de vídeo (3 s)
};
export type CampaignWeek = {
  name: string;
  spend: number;
  conversions: ConvValue[];
  messagingConversations: number | null;
  revenue: number | null;
  objective?: string | null; // Meta: OUTCOME_AWARENESS etc. (opcional: painel antigo não manda)
  impressions?: number;
  reach?: number | null;
};
export type PlatformReport = {
  current: PlatformWeek;
  previous: PlatformWeek;
  campaigns: CampaignWeek[]; // semana atual, top 6 por spend > 0
  graph: { spend: number; reach: number | null; prevSpend: number; prevReach: number | null } | null; // só meta
  graphError: string | null;
};
export type WeeklyReportNumbers = {
  workspaceId: string;
  clientName: string;
  config: ReportConfig;
  recipients: { userId: string; name: string; phone: string }[];
  meta: PlatformReport | null;
  google: PlatformReport | null;
  pinterest?: PlatformReport | null; // opcional: painel antigo não manda
  balances: { platform: 'meta_ads' | 'google_ads' | 'pinterest_ads'; display: string; runwayDays: number | null }[];
};

export type WhatsappWeek = {
  connected: boolean;
  numbers: { label: string; connected: boolean }[];
  current: { newConversations: number; leads: number; qualified: number; won: number };
  previous: { newConversations: number };
  topTags: string[];
};

export type AiText = {
  destaquesMeta: string[];
  destaquesGoogle: string[];
  leitura: string;
  pergunta: string;
  pontosExtras: string[];
};
