/**
 * RebalanceDecider — Cérebro do bot (refatorado)
 *
 * Melhorias implementadas:
 *   1. Regra 10× lucro/gas: só rebalanceia se fee_24h >= 10× custo de gas
 *   2. Circuit breaker de flash crash: detecta queda brusca e entra em modo de espera
 *   3. Bollinger Band Squeeze: estreita range ao máximo durante squeeze
 *   4. Check econômico com fórmula Volume/TVL Share real
 *   5. Acúmulo de aportes mensais: injeta depósito junto com rebalance natural
 *   6. Auto-compound: fee acumulada é reinvestida no capital de trabalho
 *   7. Parâmetros adaptativos por estágio de capital (EARLY/MID/MATURE)
 */

import { BotConfig, resolveStage, CapitalStageParams } from "../../config/bot.config";
import { MarketData } from "../analysis/market";
import { RangeCalculator, RangeResult } from "../analysis/range";

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

export interface DecisionInput {
  market:     MarketData;
  idealRange: RangeResult;
  position: {
    lowerPrice:        number;
    upperPrice:        number;
    entryPrice:        number;
    liquidityUSD:      number;
    feeAccumulatedUSD: number;
    lastRebalanceTs:   number;
  };
  config:            BotConfig;
  pendingDepositUSD: number;   // aporte acumulado aguardando rebalance
}

export interface Decision {
  shouldRebalance: boolean;
  reason:          string;
  checks: {
    priceOutOfRange:       boolean;
    deviationSufficient:   boolean;
    cooldownPassed:        boolean;
    profitToGasOk:         boolean;
    notInFlashCrash:       boolean;
  };
  estimatedIL:         number;
  projectedFee24h:     number;
  depositToInject:     number;  // valor do aporte a injetar junto com este rebalance
  activeStage:         string;
  isSqueeze:           boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Estado interno (flash crash e squeeze são stateful)
// ─────────────────────────────────────────────────────────────────────────────

interface DeciderState {
  flashCrashUntil: number;   // timestamp até quando fica em modo de espera
  lastPrices:      number[]; // histórico recente para detectar flash crash
  sqeezeDetected:  boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// RebalanceDecider
// ─────────────────────────────────────────────────────────────────────────────

export class RebalanceDecider {
  private state: DeciderState = {
    flashCrashUntil: 0,
    lastPrices:      [],
    sqeezeDetected:  false,
  };

  constructor(private config: BotConfig) {}

  evaluate(input: DecisionInput): Decision {
    const { market, idealRange, position, config, pendingDepositUSD } = input;

    // Resolver estágio ativo pelo capital atual
    const stage = resolveStage(position.liquidityUSD, config);

    // Atualizar histórico de preços para detecção de flash crash
    this.updatePriceHistory(market.currentPrice, config);

    // ── Flash Crash Guard ─────────────────────────────────────────────────
    const flashCrashActive = this.checkFlashCrash(market, config);
    if (flashCrashActive) {
      return this.deny(
        `⚠️ Flash crash detectado — modo de espera até ${new Date(this.state.flashCrashUntil).toISOString()}`,
        { priceOutOfRange: false, deviationSufficient: false, cooldownPassed: false, profitToGasOk: false, notInFlashCrash: false },
        input, 0, 0, stage, false
      );
    }

    // ── Bollinger Squeeze ─────────────────────────────────────────────────
    const isSqueeze = this.detectBollingerSqueeze(market.prices, config);
    this.state.sqeezeDetected = isSqueeze;
    // O squeeze não bloqueia rebalance — apenas informa o RangeCalculator
    // para estreitar o range ao máximo (passado via isSqueeze no retorno)

    // ── Primeiro deploy ───────────────────────────────────────────────────
    if (position.lowerPrice === 0) {
      return this.approve(
        `Posição inicial — estágio ${stage.label}`,
        input, 0, stage, isSqueeze
      );
    }

    // ── Check 1: Preço saiu do range? ─────────────────────────────────────
    const rangeCheck = RangeCalculator.isPriceOutOfRange(
      market.currentPrice,
      position.lowerPrice,
      position.upperPrice,
      stage.deadZonePct
    );

    if (!rangeCheck.isOut) {
      return this.deny(
        "Preço dentro do range (dead zone)",
        { priceOutOfRange: false, deviationSufficient: false, cooldownPassed: false, profitToGasOk: false, notInFlashCrash: true },
        input, 0, 0, stage, isSqueeze
      );
    }

    // ── Check 2: Desvio mínimo? ───────────────────────────────────────────
    if (rangeCheck.deviationPct < stage.minDeviationPct) {
      return this.deny(
        `Desvio insuficiente: ${(rangeCheck.deviationPct * 100).toFixed(2)}% < ${(stage.minDeviationPct * 100).toFixed(2)}%`,
        { priceOutOfRange: true, deviationSufficient: false, cooldownPassed: false, profitToGasOk: false, notInFlashCrash: true },
        input, 0, 0, stage, isSqueeze
      );
    }

    // ── Check 3: Cooldown do estágio ──────────────────────────────────────
    const elapsed    = Date.now() - position.lastRebalanceTs;
    const cooldownOk = elapsed >= stage.cooldownMs;

    if (!cooldownOk) {
      const remaining = Math.ceil((stage.cooldownMs - elapsed) / 60_000);
      return this.deny(
        `Cooldown ${stage.label}: ${remaining}min restantes`,
        { priceOutOfRange: true, deviationSufficient: true, cooldownPassed: false, profitToGasOk: false, notInFlashCrash: true },
        input, 0, 0, stage, isSqueeze
      );
    }

    // ── Check 4: Regra 10× lucro/gas ─────────────────────────────────────
    // Fórmula: fee_24h = volume_24h × feeRate × (liquidityUSD / poolTVL)
    // Só rebalanceia se fee_24h >= profitToGasRatio × gasCostUSD
    const projected24h = this.projectFee24h(position, market, config);
    const gasCost      = config.gasCostUSD;
    const minRequired  = stage.profitToGasRatio * gasCost;
    const profitOk     = projected24h >= minRequired;

    if (!profitOk) {
      return this.deny(
        `Regra ${stage.profitToGasRatio}× gas: fee_24h $${projected24h.toFixed(5)} < mínimo $${minRequired.toFixed(5)}`,
        { priceOutOfRange: true, deviationSufficient: true, cooldownPassed: true, profitToGasOk: false, notInFlashCrash: true },
        input, 0, projected24h, stage, isSqueeze
      );
    }

    // ── IL estimada ───────────────────────────────────────────────────────
    const il = this.estimateIL(market.currentPrice, position.entryPrice, position.liquidityUSD);

    // ── Todos os checks passaram ──────────────────────────────────────────
    const depositMsg = pendingDepositUSD > 0
      ? ` | +$${pendingDepositUSD.toFixed(2)} aporte`
      : "";

    return {
      shouldRebalance: true,
      reason: `✅ ${stage.label}${isSqueeze ? " [SQUEEZE]" : ""} | saída: ${rangeCheck.side} ${(rangeCheck.deviationPct * 100).toFixed(2)}% | IL: $${il.toFixed(4)} | fee_24h: $${projected24h.toFixed(5)}${depositMsg}`,
      checks: { priceOutOfRange: true, deviationSufficient: true, cooldownPassed: true, profitToGasOk: true, notInFlashCrash: true },
      estimatedIL:     il,
      projectedFee24h: projected24h,
      depositToInject: pendingDepositUSD,
      activeStage:     stage.label,
      isSqueeze,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Flash Crash Guard
  // ─────────────────────────────────────────────────────────────────────────

  private updatePriceHistory(price: number, config: BotConfig): void {
    this.state.lastPrices.push(price);
    // Manter apenas os últimos N preços (janela de detecção + margem)
    if (this.state.lastPrices.length > config.flashCrashWindow + 5) {
      this.state.lastPrices.shift();
    }
  }

  private checkFlashCrash(market: MarketData, config: BotConfig): boolean {
    // Se ainda está em cooldown de flash crash anterior
    if (Date.now() < this.state.flashCrashUntil) return true;

    const prices = this.state.lastPrices;
    if (prices.length < config.flashCrashWindow) return false;

    const windowStart = prices[prices.length - config.flashCrashWindow];
    const current     = prices[prices.length - 1];
    const drop        = (windowStart - current) / windowStart;

    if (drop >= config.flashCrashThreshold) {
      this.state.flashCrashUntil = Date.now() + config.flashCrashCooldownMs;
      return true;
    }

    return false;
  }

  isInFlashCrashCooldown(): boolean {
    return Date.now() < this.state.flashCrashUntil;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Bollinger Band Squeeze
  // ─────────────────────────────────────────────────────────────────────────
  // Squeeze = bandas estreitas = volatilidade comprimida = rompimento iminente
  // Neste estado, estreitamos o range ao máximo para capturar o rompimento
  // com a maior concentração de liquidez possível.

  detectBollingerSqueeze(prices: number[], config: BotConfig): boolean {
    const period = config.bollingerPeriod;
    if (prices.length < period) return false;

    const slice  = prices.slice(-period);
    const mean   = slice.reduce((a, b) => a + b, 0) / period;
    const std    = Math.sqrt(slice.reduce((s, p) => s + Math.pow(p - mean, 2), 0) / period);
    const upper  = mean + config.bollingerStdDev * std;
    const lower  = mean - config.bollingerStdDev * std;
    const bWidth = (upper - lower) / mean; // largura normalizada

    // Squeeze quando largura < 2% do preço médio
    return bWidth < 0.02;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Projeção de Fee 24h — fórmula real Volume/TVL Share
  // ─────────────────────────────────────────────────────────────────────────
  // fee_24h = volume_24h × feeRate × (minha_liquidez / TVL_pool)
  // Ajustada por: inRange%, volatilidade, eficiência de posição no centro

  projectFee24h(
    position: DecisionInput["position"],
    market:   MarketData,
    config:   BotConfig
  ): number {
    const volume24h = market.volume24h ?? 500_000; // fallback conservador para ETH/USDC ARB
    const poolTVL   = market.liquidity  ?? 50_000_000; // fallback pool ETH/USDC ARB

    // Fee tier ativa (busca no config qual pool está em uso)
    const feeRate = config.feeTiers.low.feeRate; // será overriden pelo tier ativo

    // Minha participação proporcional na liquidez ativa do pool
    const share = position.liquidityUSD / poolTVL;

    // Ajuste por % do tempo estimado que o preço fica no range
    // Estimamos pelo ATR: range estreito = menos tempo no range
    const rangePct = position.upperPrice > 0
      ? (position.upperPrice - position.lowerPrice) / position.lowerPrice
      : 0.05;
    const inRangeProbability = Math.min(0.95, rangePct / (market.atrPct * 3));

    // Eficiência de posição: V3 concentra liquidez — boost real
    // Para range de 5%, concentração ~20× em relação ao V2
    const concentrationBoost = Math.min(20, 0.1 / Math.max(rangePct, 0.005));

    return volume24h * feeRate * share * inRangeProbability * concentrationBoost;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // IL (fórmula CFMM padrão)
  // ─────────────────────────────────────────────────────────────────────────

  private estimateIL(currentPrice: number, entryPrice: number, liquidityUSD: number): number {
    if (entryPrice === 0 || liquidityUSD === 0) return 0;
    const k        = currentPrice / entryPrice;
    if (k <= 0) return 0;
    const ilFactor = (2 * Math.sqrt(k)) / (1 + k) - 1;
    return Math.abs(ilFactor) * liquidityUSD;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────

  private approve(
    reason:    string,
    input:     DecisionInput,
    il:        number,
    stage:     CapitalStageParams,
    isSqueeze: boolean
  ): Decision {
    return {
      shouldRebalance: true,
      reason,
      checks: { priceOutOfRange: true, deviationSufficient: true, cooldownPassed: true, profitToGasOk: true, notInFlashCrash: true },
      estimatedIL:     il,
      projectedFee24h: this.projectFee24h(input.position, input.market, input.config),
      depositToInject: input.pendingDepositUSD,
      activeStage:     stage.label,
      isSqueeze,
    };
  }

  private deny(
    reason:    string,
    checks:    Decision["checks"],
    input:     DecisionInput,
    il:        number,
    fee24h:    number,
    stage:     CapitalStageParams,
    isSqueeze: boolean
  ): Decision {
    return {
      shouldRebalance: false,
      reason,
      checks,
      estimatedIL:     il,
      projectedFee24h: fee24h,
      depositToInject: 0,
      activeStage:     stage.label,
      isSqueeze,
    };
  }
}
