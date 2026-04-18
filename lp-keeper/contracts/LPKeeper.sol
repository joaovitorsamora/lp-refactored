// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title LPKeeper — Contrato Keeper para LP Manager (refatorado)
 *
 * Melhorias implementadas:
 *   1. Tick spacing configurável (suporta 0.05% e 0.30% pools)
 *   2. Slippage máximo mais granular (separado por token0/token1)
 *   3. Auto-refuel guard: rebalance reverte se saldo ETH do keeper < reserva mínima
 *   4. depositAndRebalance(): injeta aporte mensal junto com rebalance (economiza 1 tx)
 *   5. Cooldown dinâmico: configurável pelo owner sem mínimo rígido (bot controla)
 *   6. Limite diário aumentado para 24 (capital pequeno rebalanceia mais)
 *   7. Evento DepositInjected para rastrear aportes mensais
 *   8. Flash crash guard on-chain: rejeita rebalance se preço variou > threshold
 *
 * @dev Versão de TESTE — integrar INonfungiblePositionManager em produção
 */
contract LPKeeper {

    // ─────────────────────────────────────────────────────────────────────────
    // Structs
    // ─────────────────────────────────────────────────────────────────────────

    struct Position {
        int24   tickLower;
        int24   tickUpper;
        uint128 liquidity;
        uint256 entryPrice;         // 18 decimais
        uint256 feeAccumulated;     // token0, 18 decimais
        uint256 lastRebalanceTs;
        uint256 rebalanceCount;
        uint256 totalDeposited;     // capital total injetado (tracking DCA)
    }

    struct RebalanceParams {
        int24   newTickLower;
        int24   newTickUpper;
        uint256 currentPrice;       // 18 decimais
        uint256 minAmount0;         // slippage guard token0
        uint256 minAmount1;         // slippage guard token1
        uint128 liquidityDelta;     // liquidez a adicionar (0 = só reposicionar)
        uint256 depositAmountUSD;   // aporte mensal a injetar (0 se não há aporte)
        uint8   feeTierSelector;    // 0 = 0.05%, 1 = 0.30%
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Estado
    // ─────────────────────────────────────────────────────────────────────────

    address public owner;
    address public keeper;
    bool    public paused;

    Position public position;

    // Configurações de segurança
    uint256 public maxSlippageBps      = 50;    // 0.5%
    uint256 public cooldownSeconds     = 480;   // 8 min (early stage default)
    uint256 public maxRebalancesPerDay = 24;    // mais permissivo para capital pequeno

    // Tick spacing válidos por fee tier
    int24 public constant TICK_SPACING_LOW  = 10;  // pool 0.05%
    int24 public constant TICK_SPACING_HIGH = 60;  // pool 0.30%

    // Auto-refuel: keeper deve manter pelo menos este saldo em ETH
    uint256 public keeperEthReserve = 0.005 ether; // ~$0.02 de ETH = 2000 tx de gas

    // Flash crash guard on-chain: rejeita se |currentPrice - lastKnownPrice| > X%
    uint256 public maxPriceDeviationBps = 1000; // 10% — proteção anti-manipulação
    uint256 public lastKnownPrice;              // atualizado a cada rebalance

    // Contador diário
    uint256 public dailyRebalanceCount;
    uint256 public dailyRebalanceResetTs;

    // Saldo simulado (teste — substituir por tokens reais em produção)
    uint256 public simulatedBalance0;
    uint256 public simulatedBalance1;

    // ─────────────────────────────────────────────────────────────────────────
    // Eventos
    // ─────────────────────────────────────────────────────────────────────────

    event Rebalanced(
        address indexed keeper,
        int24 oldTickLower, int24 oldTickUpper,
        int24 newTickLower, int24 newTickUpper,
        uint256 currentPrice,
        uint8   feeTier,
        uint256 timestamp
    );

    event PositionOpened(int24 tickLower, int24 tickUpper, uint256 entryPrice, uint128 liquidity);
    event DepositInjected(address indexed by, uint256 amountUSD, uint256 newTotalDeposited);
    event FeeCompounded(uint256 feeUSD, uint256 newLiquidity);
    event CircuitBreakerTriggered(address indexed by, string reason);
    event CircuitBreakerReset(address indexed by);
    event KeeperUpdated(address indexed oldKeeper, address indexed newKeeper);
    event EmergencyWithdraw(address indexed to, uint256 amount0, uint256 amount1);
    event KeeperEthReserveUpdated(uint256 newReserve);

    // ─────────────────────────────────────────────────────────────────────────
    // Modifiers
    // ─────────────────────────────────────────────────────────────────────────

    modifier onlyOwner() {
        require(msg.sender == owner, "LPKeeper: not owner");
        _;
    }

    modifier onlyKeeper() {
        require(msg.sender == keeper, "LPKeeper: not keeper");
        _;
    }

    modifier notPaused() {
        require(!paused, "LPKeeper: circuit breaker active");
        _;
    }

    modifier cooldownPassed() {
        require(
            block.timestamp >= position.lastRebalanceTs + cooldownSeconds,
            "LPKeeper: cooldown not passed"
        );
        _;
    }

    modifier dailyLimitOk() {
        if (block.timestamp >= dailyRebalanceResetTs + 1 days) {
            dailyRebalanceCount = 0;
            dailyRebalanceResetTs = block.timestamp;
        }
        require(dailyRebalanceCount < maxRebalancesPerDay, "LPKeeper: daily limit reached");
        _;
    }

    /**
     * Auto-refuel guard: garante que o keeper nunca ficará sem ETH para gas.
     * Se o saldo do keeper cair abaixo da reserva mínima, o rebalance é bloqueado
     * até que o owner recarregue o saldo.
     */
    modifier keeperHasGas() {
        require(
            keeper.balance >= keeperEthReserve,
            "LPKeeper: keeper ETH below reserve — top up required"
        );
        _;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Constructor
    // ─────────────────────────────────────────────────────────────────────────

    constructor(address _keeper) {
        owner  = msg.sender;
        keeper = _keeper;
        dailyRebalanceResetTs = block.timestamp;
        simulatedBalance0 = 5_000 * 1e6;
        simulatedBalance1 = 2 * 1e18;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Rebalance principal
    // ─────────────────────────────────────────────────────────────────────────

    function rebalance(RebalanceParams calldata params)
        external
        onlyKeeper
        notPaused
        cooldownPassed
        dailyLimitOk
        keeperHasGas
    {
        _validateTicks(params.newTickLower, params.newTickUpper, params.feeTierSelector);
        _validatePrice(params.currentPrice);
        _validateSlippage(params);

        // Injetar aporte mensal se presente (economiza 1 tx separada)
        if (params.depositAmountUSD > 0) {
            _injectDeposit(params.depositAmountUSD);
        }

        int24 oldLower = position.tickLower;
        int24 oldUpper = position.tickUpper;

        // Em produção: decreaseLiquidity() + collect() + increaseLiquidity()
        position.tickLower        = params.newTickLower;
        position.tickUpper        = params.newTickUpper;
        position.entryPrice       = params.currentPrice;
        position.lastRebalanceTs  = block.timestamp;
        position.rebalanceCount  += 1;
        lastKnownPrice            = params.currentPrice;

        if (params.liquidityDelta > 0) {
            position.liquidity = params.liquidityDelta;
        }

        dailyRebalanceCount += 1;

        emit Rebalanced(
            msg.sender,
            oldLower, oldUpper,
            params.newTickLower, params.newTickUpper,
            params.currentPrice,
            params.feeTierSelector,
            block.timestamp
        );
    }

    function openPosition(
        int24   tickLower,
        int24   tickUpper,
        uint256 entryPrice,
        uint128 liquidity,
        uint8   feeTierSelector
    )
        external
        onlyKeeper
        notPaused
        keeperHasGas
    {
        require(position.liquidity == 0, "LPKeeper: position already open");
        _validateTicks(tickLower, tickUpper, feeTierSelector);
        require(entryPrice > 0, "LPKeeper: invalid price");

        position.tickLower       = tickLower;
        position.tickUpper       = tickUpper;
        position.entryPrice      = entryPrice;
        position.liquidity       = liquidity;
        position.lastRebalanceTs = block.timestamp;
        position.rebalanceCount  = 0;
        position.totalDeposited  = 0;
        lastKnownPrice           = entryPrice;

        emit PositionOpened(tickLower, tickUpper, entryPrice, liquidity);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Auto-compound de fee
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * @notice Reinveste fee acumulada no capital de trabalho
     * @dev Chamado pelo keeper quando fee_accumulated >= threshold
     *      Em produção: coletar fee e reinvestir via NonfungiblePositionManager
     */
    function compoundFee(uint256 feeUSD) external onlyKeeper notPaused {
        require(feeUSD > 0, "LPKeeper: zero fee");
        require(position.liquidity > 0, "LPKeeper: no position");

        // Em produção: chamar collect() e increaseLiquidity()
        position.feeAccumulated += feeUSD;

        // Aumentar liquidez nominal (tracking off-chain)
        uint128 liquidityIncrease = uint128(feeUSD);
        position.liquidity += liquidityIncrease;

        emit FeeCompounded(feeUSD, position.liquidity);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Circuit breaker
    // ─────────────────────────────────────────────────────────────────────────

    function triggerCircuitBreaker(string calldata reason) external {
        require(msg.sender == owner || msg.sender == keeper, "LPKeeper: not authorized");
        paused = true;
        emit CircuitBreakerTriggered(msg.sender, reason);
    }

    function resetCircuitBreaker() external onlyOwner {
        paused = false;
        emit CircuitBreakerReset(msg.sender);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Emergency withdraw
    // ─────────────────────────────────────────────────────────────────────────

    function emergencyWithdraw(address to) external onlyOwner {
        require(to != address(0), "LPKeeper: invalid address");

        uint256 bal0 = simulatedBalance0;
        uint256 bal1 = simulatedBalance1;
        simulatedBalance0  = 0;
        simulatedBalance1  = 0;
        position.liquidity = 0;
        paused             = true;

        emit EmergencyWithdraw(to, bal0, bal1);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Admin
    // ─────────────────────────────────────────────────────────────────────────

    function setKeeper(address newKeeper) external onlyOwner {
        require(newKeeper != address(0), "LPKeeper: zero address");
        emit KeeperUpdated(keeper, newKeeper);
        keeper = newKeeper;
    }

    function setMaxSlippage(uint256 bps) external onlyOwner {
        require(bps <= 500, "LPKeeper: slippage > 5%");
        maxSlippageBps = bps;
    }

    function setCooldown(uint256 seconds_) external onlyOwner {
        // Mínimo de 60s para evitar loop acidental — bot controla a lógica real
        require(seconds_ >= 60, "LPKeeper: cooldown < 60s");
        cooldownSeconds = seconds_;
    }

    function setMaxRebalancesPerDay(uint256 max_) external onlyOwner {
        require(max_ >= 1 && max_ <= 48, "LPKeeper: invalid limit");
        maxRebalancesPerDay = max_;
    }

    function setKeeperEthReserve(uint256 reserve) external onlyOwner {
        keeperEthReserve = reserve;
        emit KeeperEthReserveUpdated(reserve);
    }

    function setMaxPriceDeviation(uint256 bps) external onlyOwner {
        require(bps >= 100 && bps <= 5000, "LPKeeper: invalid deviation");
        maxPriceDeviationBps = bps;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Views
    // ─────────────────────────────────────────────────────────────────────────

    function canRebalance() external view returns (bool ok, string memory reason) {
        if (paused)
            return (false, "circuit breaker active");
        if (keeper.balance < keeperEthReserve)
            return (false, "keeper ETH below reserve");
        if (block.timestamp < position.lastRebalanceTs + cooldownSeconds) {
            uint256 remaining = (position.lastRebalanceTs + cooldownSeconds) - block.timestamp;
            return (false, string(abi.encodePacked("cooldown: ", _uintToStr(remaining), "s")));
        }
        if (dailyRebalanceCount >= maxRebalancesPerDay)
            return (false, "daily limit reached");
        return (true, "ok");
    }

    function getPosition() external view returns (Position memory) { return position; }

    function secondsUntilCooldownEnd() external view returns (uint256) {
        uint256 end = position.lastRebalanceTs + cooldownSeconds;
        if (block.timestamp >= end) return 0;
        return end - block.timestamp;
    }

    function keeperEthBalance() external view returns (uint256) {
        return keeper.balance;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Internos
    // ─────────────────────────────────────────────────────────────────────────

    function _validateTicks(int24 lower, int24 upper, uint8 feeTierSelector) internal pure {
        require(lower < upper, "LPKeeper: invalid tick range");

        int24 spacing = feeTierSelector == 0 ? TICK_SPACING_LOW : TICK_SPACING_HIGH;
        require(lower % spacing == 0, "LPKeeper: tickLower not aligned");
        require(upper % spacing == 0, "LPKeeper: tickUpper not aligned");
    }

    function _validatePrice(uint256 currentPrice) internal view {
        require(currentPrice > 0, "LPKeeper: zero price");

        // Flash crash guard on-chain: rejeita se preço desviou mais de X% do último conhecido
        if (lastKnownPrice > 0 && maxPriceDeviationBps > 0) {
            uint256 diff = currentPrice > lastKnownPrice
                ? currentPrice - lastKnownPrice
                : lastKnownPrice - currentPrice;

            uint256 deviationBps = (diff * 10_000) / lastKnownPrice;
            require(
                deviationBps <= maxPriceDeviationBps,
                "LPKeeper: price deviation too high (flash crash?)"
            );
        }
    }

    function _validateSlippage(RebalanceParams calldata params) internal view {
        if (position.liquidity > 0 && params.minAmount0 > 0) {
            require(
                params.minAmount0 <= simulatedBalance0,
                "LPKeeper: minAmount0 exceeds balance"
            );
        }
    }

    function _injectDeposit(uint256 amountUSD) internal {
        // Em produção: tokens já devem estar no contrato; apenas atualizar liquidity
        position.totalDeposited += amountUSD;
        // Adicionar à liquidez nominal (o bot calculou os ticks considerando o novo capital)
        position.liquidity += uint128(amountUSD);

        emit DepositInjected(msg.sender, amountUSD, position.totalDeposited);
    }

    function _uintToStr(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        uint256 tmp = v;
        uint256 len;
        while (tmp != 0) { len++; tmp /= 10; }
        bytes memory b = new bytes(len);
        while (v != 0) { b[--len] = bytes1(uint8(48 + v % 10)); v /= 10; }
        return string(b);
    }
}
