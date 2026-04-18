/**
 * RangeCalculator — Cálculo adaptativo de range (refatorado)
 *
 * Melhorias implementadas:
 *   1. ATR multiplier adaptativo por estágio de capital (EARLY/MID/MATURE)
 *   2. Modo Squeeze: range mínimo para capturar rompimento de Bollinger
 *   3. Seleção automática de fee tier por Volume/TVL ratio
 *   4. Range assimétrico aprimorado (considera viés de LSD/yield para pares correlacionados)
 *   5. Centro adaptativo com EMA ponderada por regime
 */

import { BotConfig, resolveStage, FeeTierConfig } from "../../config/bot.config";
import { MarketData, MarketRegime } from "./market";

// ─────────────────────────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────────────────────────

export interface RangeResult {
  lower:        number;
  upper:        number;
  center:       number;
  rangePct:     number;
  isAsymmetric: boolean;
  activeTier:   FeeTierConfig;
  isSqueeze:    boolean;
  stageLabel:   string;
}

export interface FeeTierAnalysis {
  selectedTier: "low" | "high";
  reason:       string;
  lowVolTvl:    number;
  highVolTvl:   number;
}

// ─────────────────────────────────────────────────────────────────────────────
// RangeCalculator
// ─────────────────────────────────────────────────────────────────────────────

export class RangeCalculator {
  constructor(private config: BotConfig) {}

  /**
   * Calcula range otimizado considerando:
   * - Estágio de capital atual
   * - Modo squeeze (range mínimo agressivo)
   * - Regime de mercado
   * - Fee tier ativa
   */
  calculate(
    market:    MarketData,
    position:  { lowerPrice: number; upperPrice: number; entryPrice: number; liquidityUSD: number },
    isSqueeze: boolean = false
  ): RangeResult {
    const stage = resolveStage(position.liquidityUSD, this.config);

    // 1. Selecionar fee tier otimizado
    const tierAnalysis = this.selectFeeTier(market);
    const activeTier   = this.config.feeTiers[tierAnalysis.selectedTier];

    // 2. Calcular amplitude do range
    const rangePct = isSqueeze
      ? this.calcSqueezeRange(market, stage)
      : this.calcAdaptiveRangePct(market, stage);

    // 3. Centro adaptativo por regime
    const center = this.calcAdaptiveCenter(market);

    // 4. Assimetria por regime
    const { lowerMult, upperMult } = this.calcAsymmetry(market);

    const lower = center * (1 - rangePct * lowerMult);
    const upper = center * (1 + rangePct * upperMult);

    return {
      lower,
      upper,
      center,
      rangePct,
      isAsymmetric: lowerMult !== upperMult,
      activeTier,
      isSqueeze,
      stageLabel: stage.label,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Seleção automática de fee tier por Volume/TVL
  // ─────────────────────────────────────────────────────────────────────────

  selectFeeTier(market: MarketData): FeeTierAnalysis {
    const vol24h    = market.volume24h  ?? 0;
    const tvlLow    = market.liquidity  ?? 1;         // TVL da pool atual (low)
    const tvlHigh   = market.liquidityHigh ?? tvlLow * 0.1; // TVL estimada da pool high

    const volTvlLow  = tvlLow  > 0 ? vol24h / tvlLow  : 0;
    const volTvlHigh = tvlHigh > 0 ? vol24h / tvlHigh : 0;

    // Migrar para pool 0.30% se:
    //   1. Vol/TVL da pool high supera o threshold configurado
    //   2. Vol/TVL da pool high é maior que da pool low
    //      (mais fee por dólar depositado)
    const shouldSwitchToHigh =
      volTvlHigh >= this.config.feeTierSwitchVolTvlRatio &&
      volTvlHigh > volTvlLow;

    if (shouldSwitchToHigh) {
      return {
        selectedTier: "high",
        reason: `Vol/TVL pool 0.30% (${volTvlHigh.toFixed(3)}) > pool 0.05% (${volTvlLow.toFixed(3)})`,
        lowVolTvl:    volTvlLow,
        highVolTvl:   volTvlHigh,
      };
    }

    return {
      selectedTier: "low",
      reason: `Pool 0.05% com Vol/TVL ${volTvlLow.toFixed(3)} — default`,
      lowVolTvl:    volTvlLow,
      highVolTvl:   volTvlHigh,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Amplitude do range — adaptativa por estágio
  // ─────────────────────────────────────────────────────────────────────────

  private calcAdaptiveRangePct(market: MarketData, stage: ReturnType<typeof resolveStage>): number {
    const { atrPct } = market;

    // Multiplicador do estágio (mais agressivo em early, conservador em mature)
    const raw = atrPct * stage.atrMultiplier;

    // Ajuste adicional por regime
    const regimeMult = this.regimeRangeMultiplier(market.regime);
    const adjusted   = raw * regimeMult;

    return Math.max(stage.minRangePct, Math.min(stage.maxRangePct, adjusted));
  }

  /**
   * Modo Squeeze: range mínimo absoluto para maximizar concentração
   * antes de um rompimento de volatilidade comprimida.
   * Usa minRangePct do estágio + pequena margem de segurança.
   */
  private calcSqueezeRange(market: MarketData, stage: ReturnType<typeof resolveStage>): number {
    // No squeeze, forçar range próximo ao mínimo
    // Adiciona 20% sobre o mínimo para não tomar revert por ticks idênticos
    const squeezedRange = stage.minRangePct * 1.2;
    return Math.min(squeezedRange, stage.maxRangePct * 0.5);
  }

  private regimeRangeMultiplier(regime: MarketRegime): number {
    switch (regime) {
      case "SIDEWAYS":        return 0.75; // concentrado em lateral
      case "TRENDING_UP":     return 1.15;
      case "TRENDING_DOWN":   return 1.25;
      case "HIGH_VOLATILITY": return 1.50;
      default: return 1.0;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Centro adaptativo (EMA ponderada por regime)
  // ─────────────────────────────────────────────────────────────────────────

  private calcAdaptiveCenter(market: MarketData): number {
    const { currentPrice, ema20 } = market;

    switch (market.regime) {
      case "SIDEWAYS":
        // Em lateral: EMA é o melhor preditor de reversão
        return ema20 * 0.70 + currentPrice * 0.30;

      case "TRENDING_UP":
        // Em alta: seguir o preço, mas suavizado para não reposicionar em cada tick
        return ema20 * 0.35 + currentPrice * 0.65;

      case "TRENDING_DOWN":
        // Em queda: conservador — mais peso na EMA para evitar reposicionar no fundo
        return ema20 * 0.65 + currentPrice * 0.35;

      case "HIGH_VOLATILITY":
        // Alta vol: centrar no preço atual (EMA pode estar defasada)
        return currentPrice;

      default:
        return ema20 * 0.50 + currentPrice * 0.50;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Assimetria por regime
  // ─────────────────────────────────────────────────────────────────────────
  // Para pares LSD/base (ex: wstETH/WETH), adicionar viés de yield upwards.
  // Aqui implementado como flag `isLsdPair` que pode ser passado via config.

  private calcAsymmetry(
    market:    MarketData,
    isLsdPair: boolean = false
  ): { lowerMult: number; upperMult: number } {
    // LSD pairs: staking yield empurra preço gradualmente para cima
    // → mais espaço acima sempre, independente do regime
    if (isLsdPair) {
      return { lowerMult: 0.35, upperMult: 0.65 };
    }

    switch (market.regime) {
      case "TRENDING_UP":
        return { lowerMult: 0.35, upperMult: 0.65 };

      case "TRENDING_DOWN":
        return { lowerMult: 0.65, upperMult: 0.35 };

      default:
        return { lowerMult: 0.50, upperMult: 0.50 };
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Verificar se preço saiu do range (com dead zone adaptativa)
  // ─────────────────────────────────────────────────────────────────────────

  static isPriceOutOfRange(
    currentPrice: number,
    lower:        number,
    upper:        number,
    deadZonePct:  number
  ): { isOut: boolean; side: "below" | "above" | "inside"; deviationPct: number } {
    const deadLower = lower * (1 + deadZonePct);
    const deadUpper = upper * (1 - deadZonePct);

    if (currentPrice < deadLower) {
      return { isOut: true, side: "below", deviationPct: (deadLower - currentPrice) / deadLower };
    }
    if (currentPrice > deadUpper) {
      return { isOut: true, side: "above", deviationPct: (currentPrice - deadUpper) / deadUpper };
    }
    return { isOut: false, side: "inside", deviationPct: 0 };
  }
}
