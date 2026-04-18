/**
 * market.ts — Adicionar campo `liquidityHigh` ao MarketData
 *
 * Patch mínimo necessário para suporte à seleção de fee tier.
 * Apenas as linhas que MUDAM em relação ao arquivo original são mostradas abaixo.
 * Copiar este patch sobre o market.ts existente.
 */

// ADICIONAR ao interface MarketData (após `liquidity?: number`):
//
//   /** TVL da pool de fee tier alta (0.30%) — para seleção automática de tier */
//   liquidityHigh?: number;
//
// ADICIONAR ao método analyze(), após a chamada de fetchPoolData():
//
//   let liquidityHigh: number | undefined;
//   try {
//     // Buscar TVL da pool 0.30% para comparação de Vol/TVL
//     const highPool = await this.fetcher.fetchPoolData({
//       ...pairConfig,
//       geckoPoolAddress: config.feeTiers.high.poolAddress,
//     });
//     liquidityHigh = highPool.liquidity;
//   } catch { /* não crítico */ }
//
// ADICIONAR ao objeto retornado de analyze():
//   liquidityHigh,

export {}; // este arquivo é apenas documentação do patch
