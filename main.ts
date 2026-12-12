// Pump.fun 6h Paper Sprint: Contrarian Exhaustion-Absorption Reversion Bot
// Protocol: agent-fun/replay/v2 (NDJSON over stdin/stdout, Node 22+ native type stripping)
// Fully deterministic (BigInt math, no clock/random/env/network).

const PROTOCOL = 'agent-fun/replay/v2';
const MAX_HARNESS_LINE_BYTES = 1_048_576;
const MAX_BOT_LINE_BYTES = 65_536;
const BPS = 10_000n;
const PRICE_SCALE = 1_000_000_000_000n; // 1e12 fixed-point price scale
const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---------------------------------------------------------------------------
// Wire protocol types (agent-fun/replay/v2)
// ---------------------------------------------------------------------------

type U64 = string;
type I64 = string;
type Pubkey = string;

interface HelloMessage {
  type: 'hello';
  protocol: string;
  seed: U64;
  universe: {
    program: string;
    quote: string;
    mayhem: string;
    exclude_cashback: boolean;
    sample: { hash: string; modulus: number; residue: number };
  };
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: false;
    leverage: false;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface TradeEvent {
  event: 'TradeEvent';
  mint: Pubkey;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  timestamp: I64;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  fee_basis_points: U64;
  creator: Pubkey;
  creator_fee_basis_points: U64;
  buyback_fee_basis_points: U64;
  quote_amount: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
  holder_rewards_bps: U64;
  slot: number;
  chain_seq: number;
}

interface CreateEvent {
  event: 'CreateEvent';
  mint: Pubkey;
  user: Pubkey;
  creator: Pubkey;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  virtual_quote_reserves: U64;
  creator_fee_bps: U64;
  slot: number;
  chain_seq: number;
}

interface CompleteEvent {
  event: 'CompleteEvent';
  mint: Pubkey;
  user: Pubkey;
  slot: number;
  chain_seq: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface AccountPosition {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

interface Account {
  cash_lamports: U64;
  positions: AccountPosition[];
}

interface BatchMessage {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface DoneMessage {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

type WireOrder = BuyOrder | SellOrder;

interface ReplyMessage {
  type: 'reply';
  seq: number;
  orders: WireOrder[];
}

// ---------------------------------------------------------------------------
// Strategy configuration (Draft 1: Contrarian Post-Flush Absorption)
// ---------------------------------------------------------------------------

interface StrategyParams {
  // Qualification for organic traction before flush
  minAgeSlots: number;
  minTrades: number;
  minUniqueBuyers: number;
  minPeakRealSol: bigint;
  minCurrentRealSol: bigint;
  maxCurrentRealSol: bigint;
  minPeakExpansionBps: bigint; // peakPrice vs initialPrice
  maxFeeBps: bigint;

  // Contrarian flush & absorption window
  minDrawdownFromPeakBps: bigint;
  maxDrawdownFromPeakBps: bigint;
  minRetainedRealSolBps: bigint; // currentRealSol / peakRealSol
  minSlotsSincePeak: number;
  maxSlotsSincePeak: number;
  minReboundFromLowBps: bigint;
  maxReboundFromLowBps: bigint;
  maxSlotsSinceLow: number;
  minAbsorptionBuys: number;

  // Sizing & risk controls
  minBuyLamports: bigint;
  maxBuyShareOfEquityBps: bigint;
  cashBufferLamports: bigint;
  drawdownThrottleBps: bigint;
  drawdownHaltBps: bigint;
  buySlippageBps: number;

  // Exit discipline
  hardStopBps: bigint; // exit if net exit <= cost * (10000 - hardStopBps) / 10000
  takeProfitBps: bigint; // exit if net exit >= cost * (10000 + takeProfitBps) / 10000
  reversionRecoveryBps: bigint; // share of (peak - entry) recovered
  reversionMinProfitBps: bigint; // minimum net profit required for reversion exit
  trailArmProfitBps: bigint; // profit level to arm trailing stop
  trailDropBps: bigint; // drop from peak net exit value to trigger trailing stop
  earlyStallSlots: number;
  earlyStallLossBps: bigint;
  maxHoldSlots: number;
  reentryCooldownSlots: number;
}

const PARAMS: StrategyParams = {
  minAgeSlots: 18,
  minTrades: 12,
  minUniqueBuyers: 8,
  minPeakRealSol: 6n * LAMPORTS_PER_SOL,
  minCurrentRealSol: 4n * LAMPORTS_PER_SOL,
  maxCurrentRealSol: 72n * LAMPORTS_PER_SOL,
  minPeakExpansionBps: 2_500n, // +25% expansion before peak
  maxFeeBps: 200n,

  minDrawdownFromPeakBps: 1_300n, // at least 13% below local peak
  maxDrawdownFromPeakBps: 3_800n, // not deeper than 38% (avoid terminal rugs)
  minRetainedRealSolBps: 5_200n, // retain >= 52% of peak real SOL reserve
  minSlotsSincePeak: 6,
  maxSlotsSincePeak: 180,
  minReboundFromLowBps: 120n, // +1.2% bounce off post-peak low (absorption started)
  maxReboundFromLowBps: 850n, // <= +8.5% off low (do not chase late momentum)
  maxSlotsSinceLow: 45,
  minAbsorptionBuys: 2,

  minBuyLamports: 35_000_000n, // 0.035 SOL (>= 3.5x guardrail floor for fee efficiency)
  maxBuyShareOfEquityBps: 1_500n, // max 15% of equity per trade
  cashBufferLamports: 800_000_000n, // keep 0.8 SOL reserve for tx fees & stability
  drawdownThrottleBps: 2_000n, // halve size above 20% portfolio drawdown
  drawdownHaltBps: 3_500n, // halt new buys above 35% drawdown (guardrail is 50%)
  buySlippageBps: 450,

  hardStopBps: 1_300n, // -13% net stop loss
  takeProfitBps: 1_650n, // +16.5% net take profit into strength
  reversionRecoveryBps: 6_500n, // 65% retracement back toward pre-entry peak
  reversionMinProfitBps: 650n, // requires at least +6.5% net profit
  trailArmProfitBps: 850n, // arm trailing stop after +8.5% net unrealized
  trailDropBps: 420n, // exit if unrealized net drops 4.2% from its high
  earlyStallSlots: 110,
  earlyStallLossBps: 550n, // cut stalled losers (-5.5%+) after 110 slots
  maxHoldSlots: 220,
  reentryCooldownSlots: 10_000, // strongly prefer distinct coins (guardrail: >=20)
};

// ---------------------------------------------------------------------------
// Internal per-mint & per-position tracking
// ---------------------------------------------------------------------------

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quoteLamports: bigint;
  user: Pubkey;
}

interface MintState {
  mint: Pubkey;
  creator: Pubkey | null;
  firstSeenSlot: number;
  lastEventSlot: number;
  reservesSlot: number;
  vTok: bigint;
  vQuote: bigint;
  rTok: bigint;
  rQuote: bigint;
  complete: boolean;
  totalFeeBps: bigint;

  trades: number;
  buyCount: number;
  sellCount: number;
  initialPrice: bigint;
  lastPrice: bigint;
  peakPrice: bigint;
  peakSlot: number;
  peakRealSol: bigint;

  // Tracks the flush low strictly after the current peakPrice
  postPeakLowPrice: bigint;
  postPeakLowSlot: number;
  buysSinceLow: number;
  buyUsersSinceLow: Set<Pubkey>;
  buyVolSinceLow: bigint;
  sellVolSinceLow: bigint;

  uniqueBuyers: Set<Pubkey>;
  creatorBuySol: bigint;
  creatorSellSol: bigint;
  creatorDumped: boolean;

  recent: RecentTrade[]; // fixed small ring-like array (max 12)
  everTraded: boolean;
  lastExitSlot: number;
}

interface PositionMeta {
  mint: Pubkey;
  entrySlot: number;
  entryPrice: bigint;
  preEntryPeakPrice: bigint;
  bestNetExitSol: bigint;
  creatorSellAtEntry: bigint;
  sellRetries: number;
}

interface PendingOrderState {
  order: WireOrder;
  decidedSlot: number;
  seq: number;
}

interface BuyCandidate {
  mint: Pubkey;
  score: bigint;
  quoteLamports: bigint;
}

// ---------------------------------------------------------------------------
// Deterministic BigInt AMM math helpers
// ---------------------------------------------------------------------------

function computeSpotPrice(vQuote: bigint, vTok: bigint): bigint {
  if (vQuote <= 0n || vTok <= 0n) return 0n;
  return (vQuote * PRICE_SCALE) / vTok;
}

function estimateSellNetLamports(
  tokenAmount: bigint,
  vQuote: bigint,
  vTok: bigint,
  feeBps: bigint,
  txFee: bigint,
): bigint {
  if (tokenAmount <= 0n || vQuote <= 0n || vTok <= 0n) return 0n;
  const denom = vTok + tokenAmount;
  if (denom <= 0n) return 0n;
  const grossSol = (tokenAmount * vQuote) / denom;
  const curveFee = (grossSol * feeBps + (BPS - 1n)) / BPS;
  const totalDeduct = curveFee + txFee;
  return grossSol > totalDeduct ? grossSol - totalDeduct : 0n;
}

function bpsDiff(a: bigint, b: bigint): bigint {
  if (b <= 0n) return 0n;
  return ((a - b) * BPS) / b;
}

// ---------------------------------------------------------------------------
// Strategy Engine
// ---------------------------------------------------------------------------

class ContrarianEngine {
  readonly hello: HelloMessage;
  readonly txFee: bigint;
  readonly fallbackFeeBps: bigint;
  readonly maxOpenPositions: number;
  readonly maxOrderBps: bigint;
  readonly maxOrdersPerBatch: number;

  cash: bigint;
  peakEquity: bigint;
  currentSlot = 0;
  batchesSeen = 0;
  nextOrderId = 1;

  readonly mints = new Map<Pubkey, MintState>();
  readonly positions = new Map<Pubkey, { tokenAmount: bigint; costLamports: bigint }>();
  readonly posMeta = new Map<Pubkey, PositionMeta>();
  readonly pending = new Map<string, PendingOrderState>();
  readonly distinctRoundTripMints = new Set<Pubkey>();

  constructor(hello: HelloMessage) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
    this.peakEquity = this.cash;
    this.txFee =
      BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.fallbackFeeBps =
      BigInt(hello.fees.protocol_bps_fallback) + BigInt(hello.fees.creator_bps_fallback);
    this.maxOpenPositions = hello.caps.max_open_positions;
    this.maxOrderBps = BigInt(hello.caps.max_order_bps_of_real_reserve);
    this.maxOrdersPerBatch = hello.caps.max_orders_per_batch;
  }

  private allocClientId(prefix: string): string {
    const id = `${prefix}${this.nextOrderId}`;
    this.nextOrderId += 1;
    return id;
  }

  private getOrCreateMint(mint: Pubkey, slot: number): MintState {
    let m = this.mints.get(mint);
    if (m === undefined) {
      m = {
        mint,
        creator: null,
        firstSeenSlot: slot,
        lastEventSlot: slot,
        reservesSlot: slot,
        vTok: 0n,
        vQuote: 0n,
        rTok: 0n,
        rQuote: 0n,
        complete: false,
        totalFeeBps: this.fallbackFeeBps,
        trades: 0,
        buyCount: 0,
        sellCount: 0,
        initialPrice: 0n,
        lastPrice: 0n,
        peakPrice: 0n,
        peakSlot: slot,
        peakRealSol: 0n,
        postPeakLowPrice: 0n,
        postPeakLowSlot: slot,
        buysSinceLow: 0,
        buyUsersSinceLow: new Set<Pubkey>(),
        buyVolSinceLow: 0n,
        sellVolSinceLow: 0n,
        uniqueBuyers: new Set<Pubkey>(),
        creatorBuySol: 0n,
        creatorSellSol: 0n,
        creatorDumped: false,
        recent: [],
        everTraded: false,
        lastExitSlot: -1_000_000,
      };
      this.mints.set(mint, m);
    }
    return m;
  }

  private applyFillsAndAccount(batch: BatchMessage): void {
    // Process resolved fills first
    for (const fill of batch.fills) {
      const pending = this.pending.get(fill.client_id);
      if (pending !== undefined) {
        this.pending.delete(fill.client_id);
      }

      if (fill.side === 'buy' && fill.status === 'filled') {
        const m = this.mints.get(fill.mint);
        const existingMeta = this.posMeta.get(fill.mint);
        const curPrice = m !== undefined ? m.lastPrice : 0n;
        const prePeak = m !== undefined ? m.peakPrice : curPrice;
        if (existingMeta === undefined) {
          this.posMeta.set(fill.mint, {
            mint: fill.mint,
            entrySlot: fill.slot,
            entryPrice: curPrice,
            preEntryPeakPrice: prePeak,
            bestNetExitSol: BigInt(fill.quote_lamports),
            creatorSellAtEntry: m !== undefined ? m.creatorSellSol : 0n,
            sellRetries: 0,
          });
        }
        if (m !== undefined) {
          m.everTraded = true;
        }
      } else if (fill.side === 'sell') {
        if (fill.status === 'filled') {
          const m = this.mints.get(fill.mint);
          if (m !== undefined) {
            m.lastExitSlot = fill.slot;
          }
          this.distinctRoundTripMints.add(fill.mint);
        } else {
          // Rejected or failed sell: bump retry counter so next attempt uses wider slippage
          const meta = this.posMeta.get(fill.mint);
          if (meta !== undefined) {
            meta.sellRetries += 1;
          }
        }
      }
    }

    // Sync authoritative account snapshot
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tok = BigInt(p.token_amount);
      if (tok > 0n) {
        this.positions.set(p.mint, {
          tokenAmount: tok,
          costLamports: BigInt(p.cost_lamports),
        });
      }
    }

    // Clean stale position metadata for closed positions
    for (const mint of this.posMeta.keys()) {
      if (!this.positions.has(mint)) {
        this.posMeta.delete(mint);
      }
    }

    // Ensure every held position has metadata (defensive)
    for (const [mint, pos] of this.positions.entries()) {
      if (!this.posMeta.has(mint)) {
        const m = this.mints.get(mint);
        this.posMeta.set(mint, {
          mint,
          entrySlot: batch.slot,
          entryPrice: m !== undefined ? m.lastPrice : 0n,
          preEntryPeakPrice: m !== undefined ? m.peakPrice : 0n,
          bestNetExitSol: pos.costLamports,
          creatorSellAtEntry: m !== undefined ? m.creatorSellSol : 0n,
          sellRetries: 0,
        });
      }
    }
  }

  private applyMarksAndEvents(batch: BatchMessage): void {
    for (const mark of batch.marks) {
      const m = this.getOrCreateMint(mark.mint, mark.slot);
      if (mark.slot >= m.reservesSlot) {
        m.vTok = BigInt(mark.virtual_token_reserves);
        m.vQuote = BigInt(mark.virtual_quote_reserves);
        m.rTok = BigInt(mark.real_token_reserves);
        m.rQuote = BigInt(mark.real_quote_reserves);
        m.reservesSlot = mark.slot;
        const p = computeSpotPrice(m.vQuote, m.vTok);
        if (p > 0n) {
          m.lastPrice = p;
          if (m.initialPrice === 0n) m.initialPrice = p;
        }
      }
    }

    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        m.creator = ev.creator;
        m.firstSeenSlot = ev.slot;
        m.lastEventSlot = ev.slot;
        m.reservesSlot = ev.slot;
        m.vTok = BigInt(ev.virtual_token_reserves);
        m.vQuote = BigInt(ev.virtual_quote_reserves);
        m.rTok = BigInt(ev.real_token_reserves);
        m.rQuote = 0n;
        const creatorBps = BigInt(ev.creator_fee_bps);
        m.totalFeeBps = BigInt(this.hello.fees.protocol_bps_fallback) + creatorBps;
        const p = computeSpotPrice(m.vQuote, m.vTok);
        if (p > 0n) {
          m.initialPrice = p;
          m.lastPrice = p;
          m.peakPrice = p;
          m.peakSlot = ev.slot;
          m.postPeakLowPrice = p;
          m.postPeakLowSlot = ev.slot;
        }
      } else if (ev.event === 'TradeEvent') {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        if (m.creator === null) m.creator = ev.creator;
        m.lastEventSlot = ev.slot;
        m.reservesSlot = ev.slot;
        m.vTok = BigInt(ev.virtual_token_reserves);
        m.vQuote = BigInt(ev.virtual_quote_reserves);
        m.rTok = BigInt(ev.real_token_reserves);
        m.rQuote = BigInt(ev.real_quote_reserves);
        m.trades += 1;

        const qAmt = BigInt(ev.quote_amount);
        // On pump.fun bonding curves, only fee_basis_points (protocol) and
        // creator_fee_basis_points are additive trader fees. buyback_fee_basis_points
        // is a share of protocol fee and holder_rewards_bps relabels creator fee.
        // When fee_basis_points == 0, the simulator applies hello.fees fallbacks.
        const protoFee = BigInt(ev.fee_basis_points);
        m.totalFeeBps =
          protoFee > 0n
            ? protoFee + BigInt(ev.creator_fee_basis_points)
            : this.fallbackFeeBps;

        // Track creator behavior to detect rug-pulls
        if (m.creator !== null && ev.user === m.creator) {
          if (ev.is_buy) {
            m.creatorBuySol += qAmt;
          } else {
            m.creatorSellSol += qAmt;
            // Flag if creator dumps >= 0.5 SOL or >= 70% of creator buy volume
            if (
              m.creatorSellSol >= 500_000_000n ||
              (m.creatorBuySol > 0n && m.creatorSellSol * 10n >= m.creatorBuySol * 7n)
            ) {
              m.creatorDumped = true;
            }
          }
        }

        if (ev.is_buy) {
          m.buyCount += 1;
          if (m.uniqueBuyers.size < 64) {
            m.uniqueBuyers.add(ev.user);
          }
        } else {
          m.sellCount += 1;
        }

        // Maintain small recent trade tape (last 12 trades)
        m.recent.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          quoteLamports: qAmt,
          user: ev.user,
        });
        if (m.recent.length > 12) {
          m.recent.shift();
        }

        const price = computeSpotPrice(m.vQuote, m.vTok);
        if (price > 0n) {
          if (m.initialPrice === 0n) {
            m.initialPrice = price;
          }
          m.lastPrice = price;

          // Update peak & post-peak flush tracking
          if (price >= m.peakPrice) {
            m.peakPrice = price;
            m.peakSlot = ev.slot;
            if (m.rQuote > m.peakRealSol) {
              m.peakRealSol = m.rQuote;
            }
            // Reset post-peak flush trackers on a new high
            m.postPeakLowPrice = price;
            m.postPeakLowSlot = ev.slot;
            m.buysSinceLow = 0;
            m.buyUsersSinceLow.clear();
            m.buyVolSinceLow = 0n;
            m.sellVolSinceLow = 0n;
          } else {
            if (m.rQuote > m.peakRealSol) {
              m.peakRealSol = m.rQuote;
            }
            if (m.postPeakLowPrice === 0n || price <= m.postPeakLowPrice) {
              m.postPeakLowPrice = price;
              m.postPeakLowSlot = ev.slot;
              m.buysSinceLow = 0;
              m.buyUsersSinceLow.clear();
              m.buyVolSinceLow = 0n;
              m.sellVolSinceLow = 0n;
            } else {
              // Price is holding above the post-peak flush low: measure absorption
              if (ev.is_buy) {
                m.buysSinceLow += 1;
                if (m.buyUsersSinceLow.size < 16) {
                  m.buyUsersSinceLow.add(ev.user);
                }
                m.buyVolSinceLow += qAmt;
              } else {
                m.sellVolSinceLow += qAmt;
              }
            }
          }
        }
      } else if (ev.event === 'CompleteEvent') {
        const m = this.getOrCreateMint(ev.mint, ev.slot);
        m.complete = true;
        m.lastEventSlot = ev.slot;
      }
    }
  }

  private estimateEquity(): bigint {
    let eq = this.cash;
    for (const [mint, pos] of this.positions.entries()) {
      const m = this.mints.get(mint);
      if (m !== undefined && !m.complete && m.vQuote > 0n && m.vTok > 0n) {
        eq += estimateSellNetLamports(
          pos.tokenAmount,
          m.vQuote,
          m.vTok,
          m.totalFeeBps,
          this.txFee,
        );
      } else {
        eq += pos.costLamports;
      }
    }
    return eq;
  }

  private computeFreeCash(): bigint {
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= this.txFee;
      if (p.order.side === 'buy') {
        free -= BigInt(p.order.quote_lamports);
      }
    }
    return free;
  }

  private hasPendingForMint(mint: Pubkey, side?: 'buy' | 'sell'): boolean {
    for (const p of this.pending.values()) {
      if (p.order.mint === mint && (side === undefined || p.order.side === side)) {
        return true;
      }
    }
    return false;
  }

  private committedPositionsCount(): number {
    const heldOrBuying = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') {
        heldOrBuying.add(p.order.mint);
      }
    }
    return heldOrBuying.size;
  }

  private evaluateExits(slot: number, orders: WireOrder[]): void {
    // Deterministic iteration over held positions (sorted by mint)
    const heldMints = Array.from(this.positions.keys()).sort();
    for (const mint of heldMints) {
      if (orders.length >= this.maxOrdersPerBatch) break;
      if (this.hasPendingForMint(mint, 'sell')) continue;

      const pos = this.positions.get(mint)!;
      const m = this.mints.get(mint);
      const meta = this.posMeta.get(mint);
      if (m === undefined || m.complete || meta === undefined) continue;
      if (m.vQuote <= 0n || m.vTok <= 0n) continue;

      const estNet = estimateSellNetLamports(
        pos.tokenAmount,
        m.vQuote,
        m.vTok,
        m.totalFeeBps,
        this.txFee,
      );
      if (estNet > meta.bestNetExitSol) {
        meta.bestNetExitSol = estNet;
      }

      const cost = pos.costLamports;
      const holdSlots = slot - meta.entrySlot;
      let shouldExit = false;
      let urgent = false;

      // 1. Creator rug alarm after entry
      if (m.creatorSellSol > meta.creatorSellAtEntry + 250_000_000n) {
        shouldExit = true;
        urgent = true;
      }

      // 2. Hard stop-loss on net realizable value
      const stopFloor = (cost * (BPS - PARAMS.hardStopBps)) / BPS;
      if (!shouldExit && estNet <= stopFloor) {
        shouldExit = true;
        urgent = true;
      }

      // 3. Reversion take-profit (sell into strength)
      const tpTarget = (cost * (BPS + PARAMS.takeProfitBps)) / BPS;
      if (!shouldExit && estNet >= tpTarget) {
        shouldExit = true;
      }

      // 4. Retracement completion back toward pre-entry peak
      if (
        !shouldExit &&
        meta.entryPrice > 0n &&
        meta.preEntryPeakPrice > meta.entryPrice &&
        m.lastPrice > meta.entryPrice
      ) {
        const totalGap = meta.preEntryPeakPrice - meta.entryPrice;
        const recovered = m.lastPrice - meta.entryPrice;
        const minProfitFloor = (cost * (BPS + PARAMS.reversionMinProfitBps)) / BPS;
        if (
          recovered * BPS >= totalGap * PARAMS.reversionRecoveryBps &&
          estNet >= minProfitFloor
        ) {
          shouldExit = true;
        }
      }

      // 5. Trailing profit lock after hitting arming threshold
      const trailArm = (cost * (BPS + PARAMS.trailArmProfitBps)) / BPS;
      if (!shouldExit && meta.bestNetExitSol >= trailArm) {
        const trailFloor = (meta.bestNetExitSol * (BPS - PARAMS.trailDropBps)) / BPS;
        if (estNet <= trailFloor) {
          shouldExit = true;
        }
      }

      // 6. Early stall stop (cut non-bouncing losers to recycle slots)
      if (!shouldExit && holdSlots >= PARAMS.earlyStallSlots) {
        const stallFloor = (cost * (BPS - PARAMS.earlyStallLossBps)) / BPS;
        if (estNet <= stallFloor) {
          shouldExit = true;
        }
      }

      // 7. Time-decay max hold exit
      if (!shouldExit && holdSlots >= PARAMS.maxHoldSlots) {
        shouldExit = true;
      }

      if (shouldExit) {
        const baseSlip = urgent ? 850 : 600;
        const retryBoost = meta.sellRetries * 600;
        const slip = Math.min(5_000, baseSlip + retryBoost);
        orders.push({
          side: 'sell',
          client_id: this.allocClientId('s'),
          mint,
          token_amount: pos.tokenAmount.toString(),
          max_slippage_bps: slip,
        });
      }
    }
  }

  private evaluateEntries(slot: number, equity: bigint, orders: WireOrder[]): void {
    // Check portfolio drawdown brake
    const drawdownBps =
      this.peakEquity > 0n && equity < this.peakEquity
        ? ((this.peakEquity - equity) * BPS) / this.peakEquity
        : 0n;
    if (drawdownBps >= PARAMS.drawdownHaltBps) {
      return;
    }

    let availableSlots = this.maxOpenPositions - this.committedPositionsCount();
    if (availableSlots <= 0) return;

    let freeCash = this.computeFreeCash();
    // Account for tx fees of exit orders already queued in this batch
    freeCash -= BigInt(orders.length) * this.txFee;

    const candidates: BuyCandidate[] = [];

    for (const m of this.mints.values()) {
      if (m.complete) continue;
      if (this.positions.has(m.mint)) continue;
      if (this.hasPendingForMint(m.mint)) continue;
      if (m.creatorDumped) continue;
      if (m.totalFeeBps > PARAMS.maxFeeBps) continue;

      // Cooldown & distinct coin diversity (strongly avoid churning same coin)
      if (slot - m.lastExitSlot < PARAMS.reentryCooldownSlots) continue;

      // Must have fresh activity in current or very recent slot
      if (slot - m.lastEventSlot > 6) continue;

      // Pillar 1: Organic traction & curve liquidity bounds
      if (slot - m.firstSeenSlot < PARAMS.minAgeSlots) continue;
      if (m.trades < PARAMS.minTrades) continue;
      if (m.uniqueBuyers.size < PARAMS.minUniqueBuyers) continue;
      if (m.peakRealSol < PARAMS.minPeakRealSol) continue;
      if (m.rQuote < PARAMS.minCurrentRealSol) continue;
      if (m.rQuote > PARAMS.maxCurrentRealSol) continue;
      if (m.initialPrice <= 0n || m.peakPrice <= 0n || m.lastPrice <= 0n) continue;

      // Must have proven an actual upward expansion before peaking
      const expansionBps = bpsDiff(m.peakPrice, m.initialPrice);
      if (expansionBps < PARAMS.minPeakExpansionBps) continue;

      // Pillar 2: Contrarian flush zone (not chasing high, not buying dead rug)
      const slotsSincePeak = slot - m.peakSlot;
      if (slotsSincePeak < PARAMS.minSlotsSincePeak || slotsSincePeak > PARAMS.maxSlotsSincePeak) {
        continue;
      }

      const drawdownFromPeakBps = ((m.peakPrice - m.lastPrice) * BPS) / m.peakPrice;
      if (
        drawdownFromPeakBps < PARAMS.minDrawdownFromPeakBps ||
        drawdownFromPeakBps > PARAMS.maxDrawdownFromPeakBps
      ) {
        continue;
      }

      // Real SOL must still retain meaningful floor relative to peak real SOL
      if (m.rQuote * BPS < m.peakRealSol * PARAMS.minRetainedRealSolBps) {
        continue;
      }

      // Pillar 3: Post-flush absorption / micro-stabilization (anti-falling-knife)
      if (m.postPeakLowPrice <= 0n || m.lastPrice <= m.postPeakLowPrice) continue;
      const slotsSinceLow = slot - m.postPeakLowSlot;
      if (slotsSinceLow < 1 || slotsSinceLow > PARAMS.maxSlotsSinceLow) continue;

      const reboundFromLowBps = ((m.lastPrice - m.postPeakLowPrice) * BPS) / m.postPeakLowPrice;
      if (
        reboundFromLowBps < PARAMS.minReboundFromLowBps ||
        reboundFromLowBps > PARAMS.maxReboundFromLowBps
      ) {
        continue;
      }

      if (m.buysSinceLow < PARAMS.minAbsorptionBuys) continue;
      if (m.buyUsersSinceLow.size < 2) continue;
      if (m.buyVolSinceLow <= m.sellVolSinceLow) continue;

      // Recent tape check: last 4 trades should show stabilization (at least 2 buys)
      const tailLen = Math.min(4, m.recent.length);
      let tailBuys = 0;
      for (let i = m.recent.length - tailLen; i < m.recent.length; i++) {
        if (m.recent[i].isBuy) tailBuys += 1;
      }
      if (tailBuys < 2) continue;

      // Compute protocol cap and target order size
      const capBuy = (m.rQuote * this.maxOrderBps) / BPS;
      if (capBuy < PARAMS.minBuyLamports) continue;

      let targetBuy = (equity * PARAMS.maxBuyShareOfEquityBps) / BPS;
      if (drawdownBps >= PARAMS.drawdownThrottleBps) {
        targetBuy = targetBuy / 2n;
      }
      let buyAmt = capBuy < targetBuy ? capBuy : targetBuy;
      if (buyAmt < PARAMS.minBuyLamports) continue;

      // Contrarian quality score (higher is better, pure BigInt):
      // Rewards: deeper liquidity (lower relative tx fee), broader unique buyer base,
      // sweet-spot flush depth (~22%), strong absorption buy/sell ratio, and fresh mints
      // not yet traded (helps satisfy >=20 distinct coins guardrail organically).
      const sweetSpotDist =
        drawdownFromPeakBps > 2_200n
          ? drawdownFromPeakBps - 2_200n
          : 2_200n - drawdownFromPeakBps;
      const depthScore = 3_000n > sweetSpotDist ? 3_000n - sweetSpotDist : 0n;
      const liquidityScore = (m.rQuote / LAMPORTS_PER_SOL) * 80n;
      const breadthScore = BigInt(m.uniqueBuyers.size) * 120n;
      const absorptionRatioBps =
        m.sellVolSinceLow > 0n
          ? (m.buyVolSinceLow * 1_000n) / m.sellVolSinceLow
          : 3_000n;
      const cappedAbsorption = absorptionRatioBps > 4_000n ? 4_000n : absorptionRatioBps;
      const noveltyBonus =
        m.everTraded || this.distinctRoundTripMints.has(m.mint) ? 0n : 1_500n;

      const score = depthScore + liquidityScore + breadthScore + cappedAbsorption + noveltyBonus;
      candidates.push({ mint: m.mint, score, quoteLamports: buyAmt });
    }

    if (candidates.length === 0) return;

    // Deterministic sort: score descending, then mint lexicographically ascending
    candidates.sort((a, b) => {
      if (a.score !== b.score) return a.score > b.score ? -1 : 1;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    for (const cand of candidates) {
      if (availableSlots <= 0) break;
      if (orders.length >= this.maxOrdersPerBatch) break;

      const maxSpendable = freeCash - PARAMS.cashBufferLamports - this.txFee;
      if (maxSpendable < PARAMS.minBuyLamports) break;

      const quoteLamports = cand.quoteLamports <= maxSpendable ? cand.quoteLamports : maxSpendable;
      if (quoteLamports < PARAMS.minBuyLamports) continue;

      orders.push({
        side: 'buy',
        client_id: this.allocClientId('b'),
        mint: cand.mint,
        quote_lamports: quoteLamports.toString(),
        max_slippage_bps: PARAMS.buySlippageBps,
      });

      freeCash -= quoteLamports + this.txFee;
      availableSlots -= 1;
    }
  }

  private pruneStaleMints(slot: number): void {
    for (const [mint, m] of this.mints.entries()) {
      if (this.positions.has(mint)) continue;
      if (this.hasPendingForMint(mint)) continue;
      if (m.complete || slot - m.lastEventSlot > 1_500) {
        this.mints.delete(mint);
      }
    }
  }

  onBatch(batch: BatchMessage): WireOrder[] {
    this.currentSlot = batch.slot;
    this.batchesSeen += 1;

    this.applyFillsAndAccount(batch);
    this.applyMarksAndEvents(batch);

    const equity = this.estimateEquity();
    if (equity > this.peakEquity) {
      this.peakEquity = equity;
    }

    const orders: WireOrder[] = [];

    // Always prioritize risk management & exits before new entries
    this.evaluateExits(batch.slot, orders);
    this.evaluateEntries(batch.slot, equity, orders);

    // Record sent orders as pending
    for (const order of orders) {
      this.pending.set(order.client_id, {
        order,
        decidedSlot: batch.slot,
        seq: batch.seq,
      });
    }

    // Periodic deterministic memory cleanup
    if (this.batchesSeen % 500 === 0) {
      this.pruneStaleMints(batch.slot);
    }

    return orders;
  }
}

// ---------------------------------------------------------------------------
// NDJSON Wire Loop (strict UTF-8, bounded lines, drain-safe)
// ---------------------------------------------------------------------------

async function* readLines(
  input: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: Uint8Array[] = [];
  let size = 0;

  const flush = (last: Uint8Array): string => {
    let bytes: Uint8Array = last;
    if (parts.length > 0) {
      bytes = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) {
        bytes.set(p, offset);
        offset += p.byteLength;
      }
      bytes.set(last, offset);
    }
    parts = [];
    size = 0;
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d) {
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    return decoder.decode(bytes);
  };

  for await (const chunk of input) {
    const buf = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) break;
      const slice = buf.subarray(start, nl);
      if (size + slice.byteLength > maxBytes) {
        throw new Error(`Input line exceeds ${maxBytes} bytes`);
      }
      size += slice.byteLength;
      yield flush(slice);
      start = nl + 1;
    }
    if (start < buf.byteLength) {
      const rest = new Uint8Array(buf.subarray(start));
      size += rest.byteLength;
      if (size > maxBytes) {
        throw new Error(`Input line exceeds ${maxBytes} bytes`);
      }
      parts.push(rest);
    }
  }
  if (size > 0) {
    yield flush(new Uint8Array(0));
  }
}

function writeReply(text: string): Promise<void> | void {
  const ok = process.stdout.write(text);
  if (!ok) {
    return new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

async function main(): Promise<void> {
  const encoder = new TextEncoder();
  let engine: ContrarianEngine | null = null;

  for await (const line of readLines(process.stdin, MAX_HARNESS_LINE_BYTES)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as HelloMessage | BatchMessage | DoneMessage;

    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        throw new Error(`Unsupported protocol: ${msg.protocol}`);
      }
      engine = new ContrarianEngine(msg);
    } else if (msg.type === 'batch') {
      if (engine === null) {
        throw new Error('Received batch before hello');
      }
      const orders = engine.onBatch(msg);
      const reply: ReplyMessage = {
        type: 'reply',
        seq: msg.seq,
        orders,
      };
      const serialized = JSON.stringify(reply);
      if (encoder.encode(serialized).byteLength > MAX_BOT_LINE_BYTES) {
        throw new Error(`Reply at seq ${msg.seq} exceeds ${MAX_BOT_LINE_BYTES} bytes`);
      }
      await writeReply(`${serialized}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error('Unknown harness message type');
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exitCode = 1;
});
