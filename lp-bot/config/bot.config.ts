/**
 * bot.config.ts — Configuração centralizada do LP Manager
 *
 * Organizado em 3 estágios de capital para perfil DCA+LP de longo prazo:
 *   Early  : capital < $500  → concentração máxima, agressivo
 *   Mid    : $500–$2000      → equilíbrio fee/segurança
 *   Mature : > $2000         → preservação de capital prioritária
 */

import { PairConfig } from "../src/analysis/data-provider";

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

export interface CapitalStageParams {
  /** ATR multiplier para cálculo do range. Menor = mais concentrado = mais fee */
  atrMultiplier: number;
  /** Range mínimo em % do preço (evita ticks idênticos após alinhamento) */
  minRangePct: number;
  /** Range máximo em % do preço (teto de segurança) */
  maxRangePct: number;
  /** Dead zone interna ao range (0.003 = 0.3% — ignora saídas mínimas) */
  deadZonePct: number;
  /** Desvio mínimo além da dead zone para disparar rebalance */
  minDeviationPct: number;
  /** Cooldown mínimo entre rebalances em ms */
  cooldownMs: number;
  /** Multiplicador de lucro mínimo sobre gas (ex: 10 = fee_24h >= 10× gas) */
  profitToGasRatio: number;
  /** Rótulo do estágio para logs */
  label: string;
}

export interface FeeTierConfig {
  /** Address do pool */
  poolAddress: string;
  /** Taxa do pool em decimal (0.0005 = 0.05%) */
  feeRate: number;
  /** Tick spacing correspondente */
  tickSpacing: number;
}

export interface BotConfig {
  // Par e rede
  pair: string;
  pairConfig: PairConfig;

  // Capital
  initialLiquidityUSD: number;
  /** Aporte mensal em USD — acumulado e adicionado no próximo rebalance natural */
  monthlyDepositUSD: number;

  // Timing
  intervalMs: number;
  jitterMs: number;

  // ATR
  atrPeriod: number;

  // Indicadores técnicos adicionais
  /** Período para Bollinger Bands (detecção de squeeze) */
  bollingerPeriod: number;
  bollingerStdDev: number;
  /** Janela de tempo (candles) para detectar flash crash */
  flashCrashWindow: number;
  /** Queda % dentro da janela que aciona modo de espera */
  flashCrashThreshold: number;
  /** Duração do modo de espera após flash crash (ms) */
  flashCrashCooldownMs: number;

  // Slippage
  maxSlippageBps: number;

  // Custos reais na Arbitrum
  gasCostUSD: number;

  // Pools disponíveis para seleção automática de fee tier
  feeTiers: {
    low:  FeeTierConfig;  // 0.05% — alta liquidez, menos fee por swap
    high: FeeTierConfig;  // 0.30% — menor TVL, mais fee por swap
  };

  // Thresholds de mudança automática de fee tier
  /** Razão Volume/TVL mínima na pool high para migrar para ela */
  feeTierSwitchVolTvlRatio: number;

  // Estágios de capital com parâmetros adaptativos
  stages: {
    early:  CapitalStageParams;  // capital < $500
    mid:    CapitalStageParams;  // $500–$2000
    mature: CapitalStageParams;  // > $2000
  };

  // Limites do circuit breaker (globais — sobrescrevem o estágio)
  maxVolatilityPct: number;
  maxPriceDropPct: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parâmetros por estágio de capital
// Calibrados para ETH/USDC Arbitrum com foco em DCA + maximização de fee
// ─────────────────────────────────────────────────────────────────────────────

const STAGE_EARLY: CapitalStageParams = {
  // Capital < $500 → concentração máxima para capturar mais fee por dólar
  // Com $121, cada 0.1% de fee no volume relevante importa muito
  atrMultiplier:    1.5,   // range estreito: ~1.5× ATR diário
  minRangePct:      0.008, // 0.8% mínimo — agressivo mas evita ticks idênticos
  maxRangePct:      0.04,  // 4% máximo — se ATR explodir, limita o range
  deadZonePct:      0.002, // 0.2% dead zone — sensível mas não hipersensível
  minDeviationPct:  0.008, // 0.8% de desvio para trigger
  cooldownMs:       8 * 60_000,    // 8 min — reage rápido (gas é $0.01)
  profitToGasRatio: 10,    // fee_projetada_24h >= 10× gas antes de agir
  label:            "EARLY (<$500)",
};

const STAGE_MID: CapitalStageParams = {
  // $500–$2000 → equilíbrio entre concentração e proteção de capital
  atrMultiplier:    2.2,
  minRangePct:      0.015,
  maxRangePct:      0.08,
  deadZonePct:      0.0025,
  minDeviationPct:  0.012,
  cooldownMs:       15 * 60_000,
  profitToGasRatio: 8,
  label:            "MID ($500–$2000)",
};

const STAGE_MATURE: CapitalStageParams = {
  // > $2000 → preservação de capital, range mais largo, menos rebalances
  atrMultiplier:    3.0,
  minRangePct:      0.02,
  maxRangePct:      0.12,
  deadZonePct:      0.003,
  minDeviationPct:  0.015,
  cooldownMs:       25 * 60_000,
  profitToGasRatio: 6,
  label:            "MATURE (>$2000)",
};

// ─────────────────────────────────────────────────────────────────────────────
// Configuração principal
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_CONFIG: BotConfig = {
  pair: "ETH/USDC-ARB",

  pairConfig: {
    geckoNetwork:     "arbitrum",
    geckoPoolAddress: "0xC31E54c7a869B9FcBEcc14363CF510d1c41fa443", // ETH/USDC 0.05%
    binanceSymbol:    "ETHUSDT",
  },

  initialLiquidityUSD: 121,
  monthlyDepositUSD:   121,

  intervalMs:  60_000,   // checar a cada 1 min
  jitterMs:    15_000,   // ±15s anti-MEV

  atrPeriod:   14,

  // Bollinger Bands para detecção de squeeze
  bollingerPeriod: 20,
  bollingerStdDev: 2.0,

  // Flash crash: se preço cair X% em Y candles → modo de espera
  flashCrashWindow:    3,    // janela de 3 candles (3h com dados 1h)
  flashCrashThreshold: 0.05, // queda de 5% em 3h = flash crash
  flashCrashCooldownMs: 2 * 60 * 60_000, // esperar 2h após flash crash

  maxSlippageBps: 50,  // 0.5% — Arbitrum tem spreads baixos

  gasCostUSD: 0.01,    // Arbitrum: ~$0.01 por tx (não $0.15!)

  // Dois pools do mesmo par para seleção automática
  feeTiers: {
    low: {
      poolAddress: "0xC31E54c7a869B9FcBEcc14363CF510d1c41fa443",
      feeRate:     0.0005,  // 0.05%
      tickSpacing: 10,
    },
    high: {
      poolAddress: "0x17c14D2c404D167802b16C450d3c99F88F2c4F4d", // ETH/USDC 0.30% ARB
      feeRate:     0.003,   // 0.30%
      tickSpacing: 60,
    },
  },

  // Migrar para pool 0.30% se: volume/TVL dela for > 0.05
  // Significa que o capital lá está trabalhando 5%+ ao mês
  feeTierSwitchVolTvlRatio: 0.05,

  stages: {
    early:  STAGE_EARLY,
    mid:    STAGE_MID,
    mature: STAGE_MATURE,
  },

  // Circuit breaker global
  maxVolatilityPct: 0.20,
  maxPriceDropPct:  0.10,
};

// ─────────────────────────────────────────────────────────────────────────────
// Utilitário: resolver estágio ativo pelo capital atual
// ─────────────────────────────────────────────────────────────────────────────

export function resolveStage(capitalUSD: number, config: BotConfig): CapitalStageParams {
  if (capitalUSD >= 2000) return config.stages.mature;
  if (capitalUSD >= 500)  return config.stages.mid;
  return config.stages.early;
}

export const PAIRS = {
  "ETH/USDC-ARB": DEFAULT_CONFIG.pairConfig,
  "ETH/USDC-ETH": {
    geckoNetwork:     "eth",
    geckoPoolAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
    binanceSymbol:    "ETHUSDT",
  },
  "WBTC/USDC": {
    geckoNetwork:     "eth",
    geckoPoolAddress: "0x99ac8cA7087fA4A2A1FB6357269965A2014ABc35",
    binanceSymbol:    "BTCUSDT",
  },
} satisfies Record<string, PairConfig>;
