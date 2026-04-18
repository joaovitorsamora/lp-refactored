# Guia de Migração — LP Manager Refatorado

## Arquivos alterados

```
lp-bot/config/bot.config.ts    ← reescrito
lp-bot/src/strategy/decider.ts ← reescrito
lp-bot/src/analysis/range.ts   ← reescrito
lp-keeper/contracts/LPKeeper.sol ← reescrito
```

Arquivos **não alterados**: `index.ts`, `keeper-client.ts`, `tick-math.ts`,
`data-provider.ts`, `market.ts` (exceto patch menor), `helper.ts`, `metrics.ts`.

---

## 1. bot.config.ts — O que mudou

### Antes
```typescript
gasCostUSD: 0.15,   // ERRADO: Arbitrum custa ~$0.01, não $0.15
feeRatePct: 0.0005,
tickSpacing: 10,
cooldownMs: 10 * 60_000,
```

### Depois
```typescript
gasCostUSD: 0.01,          // correto para Arbitrum
monthlyDepositUSD: 121,    // aporte DCA mensal

feeTiers: {                // dois pools para seleção automática
  low:  { poolAddress, feeRate: 0.0005, tickSpacing: 10  },
  high: { poolAddress, feeRate: 0.003,  tickSpacing: 60  },
},
feeTierSwitchVolTvlRatio: 0.05,  // migra para 0.30% quando Vol/TVL > 5%

stages: {                  // parâmetros por estágio de capital
  early:  { atrMultiplier: 1.5, cooldownMs: 8min,  profitToGasRatio: 10 },
  mid:    { atrMultiplier: 2.2, cooldownMs: 15min, profitToGasRatio: 8  },
  mature: { atrMultiplier: 3.0, cooldownMs: 25min, profitToGasRatio: 6  },
},

// Flash crash
flashCrashWindow:     3,      // janela de 3 candles
flashCrashThreshold:  0.05,   // queda de 5% em 3h
flashCrashCooldownMs: 2h,     // esperar 2h após detecção

// Bollinger Bands
bollingerPeriod: 20,
bollingerStdDev: 2.0,
```

---

## 2. decider.ts — O que mudou

### Antes
```typescript
// Check 4 estava invertido (economicOk = totalCost > feeIfStay)
// Isso significa: rebalanceava quando custo > fee projetada — ERRADO
const economicOk = totalCost > feeIfStay;

// estimateFeeIfStay usava fórmula simplificada incorreta
const feePerHour = (position.liquidityUSD * config.feeRatePct * 24) / 24;
return feePerHour * 2;
// → ignora volume real, ignora TVL, ignora concentração V3
```

### Depois
```typescript
// Bug corrigido: rebalanceia quando LUCRO justifica o custo
// Regra 10×: fee_24h >= 10 × gasCostUSD
const profitOk = projected24h >= stage.profitToGasRatio * gasCost;

// Fórmula real Volume/TVL Share:
projectFee24h() {
  const share = liquidityUSD / poolTVL;
  const concentrationBoost = 0.1 / Math.max(rangePct, 0.005); // V3 concentra até 20×
  const inRangeProbability = Math.min(0.95, rangePct / (atrPct * 3));
  return volume24h × feeRate × share × inRangeProbability × concentrationBoost;
}
```

### Novas features
```typescript
// Flash crash guard
checkFlashCrash()  → entra em modo de espera 2h se preço cair 5% em 3 candles

// Bollinger squeeze
detectBollingerSqueeze() → sinaliza quando bandas < 2% do preço médio

// Aportes mensais acumulados
depositToInject  → injetado junto com rebalance natural (economiza 1 tx)

// Parâmetros adaptativos por estágio
resolveStage(capitalUSD) → EARLY / MID / MATURE com cooldowns e multipliers diferentes
```

---

## 3. range.ts — O que mudou

### Antes
```typescript
// atrMultiplier fixo independente do capital
const raw = atrPct * config.atrMultiplier; // sempre 2.5×

// Sem seleção de fee tier
// Sem modo squeeze
// Sem considerar vol/TVL para decisão de pool
```

### Depois
```typescript
// atrMultiplier adaptativo por estágio
// EARLY  ($121): 1.5× → range estreito → mais fee por dólar
// MID    ($500): 2.2× → equilíbrio
// MATURE ($2k+): 3.0× → preservação de capital

// Seleção automática de fee tier
selectFeeTier(market) {
  volTvlLow  = volume24h / tvlLow;
  volTvlHigh = volume24h / tvlHigh;
  // Migra para 0.30% se Vol/TVL dela for > threshold E > da 0.05%
}

// Modo squeeze (Bollinger)
calcSqueezeRange() → minRangePct × 1.2 (range mínimo + 20% de margem)

// Assimetria LSD
if (isLsdPair) return { lowerMult: 0.35, upperMult: 0.65 }; // sempre mais espaço acima
```

---

## 4. LPKeeper.sol — O que mudou

### Antes
```solidity
// cooldownSeconds = 1800 (30min) com mínimo hard-coded de 300s
require(seconds_ >= 300, ...);

// Tick spacing hardcoded como 10 (só suportava pool 0.05%)
require(params.newTickLower % 10 == 0, ...);
require(params.newTickUpper % 10 == 0, ...);

// Sem proteção de gas para o keeper
// Sem injeção de aportes
// Sem auto-compound
// Sem flash crash guard on-chain
```

### Depois
```solidity
// Cooldown mínimo de 60s (bot controla a lógica real)
require(seconds_ >= 60, ...);

// Tick spacing dinâmico por feeTierSelector
int24 spacing = feeTierSelector == 0 ? 10 : 60;
require(lower % spacing == 0, ...);

// Auto-refuel guard
modifier keeperHasGas() {
    require(keeper.balance >= keeperEthReserve, "top up required");
}

// depositAndRebalance: injeta aporte junto com rebalance
if (params.depositAmountUSD > 0) { _injectDeposit(params.depositAmountUSD); }

// Auto-compound
function compoundFee(uint256 feeUSD) external onlyKeeper → reinveste fee

// Flash crash guard on-chain
_validatePrice() → rejeita se |currentPrice - lastKnownPrice| > 10%

// Novos eventos
event DepositInjected(by, amountUSD, newTotalDeposited)
event FeeCompounded(feeUSD, newLiquidity)
event KeeperEthReserveUpdated(newReserve)
```

---

## 5. index.ts — Adaptações necessárias

O `index.ts` precisa de 3 pequenas alterações para usar os novos tipos:

### a) Adicionar controle de depósito pendente

```typescript
private pendingDepositUSD = 0;
private lastDepositMonth  = -1;

// No tick(), verificar se é hora de acumular aporte:
private checkPendingDeposit(): void {
  const month = new Date().getMonth();
  if (month !== this.lastDepositMonth) {
    this.pendingDepositUSD += this.config.monthlyDepositUSD;
    this.lastDepositMonth = month;
    this.log.info(`💵 Aporte acumulado: +$${this.config.monthlyDepositUSD} | Total pendente: $${this.pendingDepositUSD}`);
  }
}
```

### b) Passar `pendingDepositUSD` para o decider

```typescript
const decision = this.decider.evaluate({
  market, idealRange, position: this.position, config: this.config,
  pendingDepositUSD: this.pendingDepositUSD,  // ← novo
});
```

### c) Limpar depósito após rebalance que o injetou

```typescript
// Em executeRebalance(), após atualizar posição:
if (prev.depositToInject > 0) {
  this.position.liquidityUSD += prev.depositToInject;
  this.pendingDepositUSD      = 0;
  this.log.info(`💵 Aporte de $${prev.depositToInject} injetado`);
}
```

### d) Usar `decision.projectedFee24h` em vez de `estimatedFeeIfStay` nos logs

---

## 6. keeper-client.ts — Adaptações necessárias

A nova assinatura do `rebalance()` no contrato inclui `feeTierSelector` e `depositAmountUSD`:

```typescript
// Em buildRebalanceParams(), adicionar:
return {
  newTickLower:   input.newTickLower,
  newTickUpper:   input.newTickUpper,
  currentPrice,
  minAmount0,
  minAmount1:     0n,
  liquidityDelta: input.liquidityDelta ?? 0n,
  depositAmountUSD: BigInt(Math.round((input.depositAmountUSD ?? 0) * 1e6)), // 6 decimais
  feeTierSelector:  input.feeTierSelector ?? 0,  // 0 = 0.05%, 1 = 0.30%
};
```

---

## ATR — Configurações recomendadas para DCA+LP de longo prazo

| Fase          | Capital      | atrMultiplier | Cooldown | Range esperado | Objetivo          |
|---------------|--------------|---------------|----------|----------------|-------------------|
| Early         | $121–$500    | 1.5×          | 8 min    | 0.8%–4%        | Máxima fee/dólar  |
| Mid           | $500–$2000   | 2.2×          | 15 min   | 1.5%–8%        | Equilíbrio        |
| Mature        | > $2000      | 3.0×          | 25 min   | 2%–12%         | Preservar capital |

Com `gasCostUSD: 0.01` (correto para Arbitrum) e `profitToGasRatio: 10`,
o bot só rebalanceia quando fee_24h projetada >= $0.10.
Para $121 na pool ETH/USDC 0.05%, isso exige ~$500k de volume diário
passando pelo tick range — comum na Arbitrum, que processa > $200M/dia.

---

## Bug crítico corrigido no Check 4

O `decider.ts` original tinha a lógica do check econômico **invertida**:

```typescript
// ANTES (bugado):
const economicOk = totalCost > feeIfStay;
// Isso rebalanceava quando CUSTO era maior que FEE — o oposto do correto

// DEPOIS (correto):
const profitOk = projected24h >= stage.profitToGasRatio * gasCost;
// Rebalanceia quando FEE projetada >= N× o custo
```
