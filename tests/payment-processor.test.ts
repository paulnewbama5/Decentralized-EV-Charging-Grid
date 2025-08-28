// PaymentProcessor.test.ts
import { describe, expect, it, vi, beforeEach } from "vitest";

// Interfaces for type safety
interface ClarityResponse<T> {
  ok: boolean;
  value: T | number; // number for error codes
}

interface ChargingSession {
  user: string;
  stationOwner: string;
  startBlock: number;
  endBlock: number | null;
  consumedKwh: number;
  paidAmount: number;
  partialPayments: number[];
  pricePerKwh: number;
  active: boolean;
  disputed: boolean;
}

interface SessionDispute {
  disputant: string;
  reason: string;
  claimedKwh: number;
  resolved: boolean;
  resolutionAmount: number | null;
  resolutionBlock: number | null;
}

interface ContractState {
  owner: string;
  paused: boolean;
  tokenContract: string;
  oracleContract: string;
  totalProcessed: number;
  feePercentage: number;
  chargingSessions: Map<number, ChargingSession>;
  sessionDisputes: Map<number, SessionDispute>;
  userSessionCount: Map<string, number>;
  blockHeight: number; // Mocked block height
}

// Mock contract implementation
class PaymentProcessorMock {
  private state: ContractState = {
    owner: "deployer",
    paused: false,
    tokenContract: "energy-token",
    oracleContract: "price-oracle",
    totalProcessed: 0,
    feePercentage: 100, // 1%
    chargingSessions: new Map(),
    sessionDisputes: new Map(),
    userSessionCount: new Map(),
    blockHeight: 1000,
  };

  private ERR_UNAUTHORIZED = 100;
  private ERR_INVALID_SESSION = 101;
  private ERR_INSUFFICIENT_BALANCE = 102;
  private ERR_INVALID_AMOUNT = 103;
  private ERR_SESSION_ACTIVE = 104;
  private ERR_SESSION_ENDED = 105;
  private ERR_INVALID_PRICE = 106;
  private ERR_ORACLE_FAIL = 107;
  private ERR_PAUSED = 108;
  private ERR_INVALID_PARAMS = 109;
  private ERR_DISPUTE_EXISTS = 110;
  private ERR_NO_DISPUTE = 111;
  private ERR_DISPUTE_RESOLVED = 112;
  private MAX_PARTIAL_PAYMENTS = 10;
  private DISPUTE_WINDOW = 144;

  // Mocked external calls
  private mockTransferTokens = vi.fn((amount: number, from: string, to: string, memo?: string) => ({ ok: true, value: true }));
  private mockGetCurrentPrice = vi.fn((region: string) => ({ ok: true, value: 10 })); // 10 units per kWh

  // Helper to increment block height
  incrementBlockHeight(increment: number) {
    this.state.blockHeight += increment;
  }

  setPaused(caller: string, newPaused: boolean): ClarityResponse<boolean> {
    if (caller !== this.state.owner) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    this.state.paused = newPaused;
    return { ok: true, value: true };
  }

  setFeePercentage(caller: string, newFee: number): ClarityResponse<boolean> {
    if (caller !== this.state.owner) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    if (newFee > 500) {
      return { ok: false, value: this.ERR_INVALID_PARAMS };
    }
    this.state.feePercentage = newFee;
    return { ok: true, value: true };
  }

  startSession(caller: string, stationOwner: string, region: string, estimatedKwh: number): ClarityResponse<number> {
    if (this.state.paused) {
      return { ok: false, value: this.ERR_PAUSED };
    }
    if (estimatedKwh <= 0) {
      return { ok: false, value: this.ERR_INVALID_AMOUNT };
    }
    const priceResponse = this.mockGetCurrentPrice(region);
    if (!priceResponse.ok) {
      return { ok: false, value: this.ERR_ORACLE_FAIL };
    }
    const price = priceResponse.value as number;
    if (price <= 0) {
      return { ok: false, value: this.ERR_INVALID_PRICE };
    }
    const initialCost = estimatedKwh * price;
    // Mock transfer to escrow
    const transferResult = this.mockTransferTokens(initialCost, caller, "contract", "start");
    if (!transferResult.ok) {
      return transferResult as ClarityResponse<number>;
    }
    const userCount = this.state.userSessionCount.get(caller) ?? 0;
    const sessionId = userCount + 1;
    this.state.chargingSessions.set(sessionId, {
      user: caller,
      stationOwner,
      startBlock: this.state.blockHeight,
      endBlock: null,
      consumedKwh: 0,
      paidAmount: 0,
      partialPayments: [],
      pricePerKwh: price,
      active: true,
      disputed: false,
    });
    this.state.userSessionCount.set(caller, sessionId);
    return { ok: true, value: sessionId };
  }

  updateConsumption(caller: string, sessionId: number, additionalKwh: number): ClarityResponse<number> {
    if (this.state.paused) {
      return { ok: false, value: this.ERR_PAUSED };
    }
    const session = this.state.chargingSessions.get(sessionId);
    if (!session) {
      return { ok: false, value: this.ERR_INVALID_SESSION };
    }
    if (!session.active) {
      return { ok: false, value: this.ERR_SESSION_ENDED };
    }
    if (caller !== session.user && caller !== session.stationOwner) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    if (additionalKwh <= 0) {
      return { ok: false, value: this.ERR_INVALID_AMOUNT };
    }
    if (session.partialPayments.length >= this.MAX_PARTIAL_PAYMENTS) {
      return { ok: false, value: this.ERR_INVALID_PARAMS };
    }
    const price = session.pricePerKwh;
    const additionalCost = additionalKwh * price;
    session.consumedKwh += additionalKwh;
    session.partialPayments.push(additionalCost);
    this.state.chargingSessions.set(sessionId, session);
    return { ok: true, value: additionalCost };
  }

  endSession(caller: string, sessionId: number): ClarityResponse<number> {
    if (this.state.paused) {
      return { ok: false, value: this.ERR_PAUSED };
    }
    const session = this.state.chargingSessions.get(sessionId);
    if (!session) {
      return { ok: false, value: this.ERR_INVALID_SESSION };
    }
    if (!session.active) {
      return { ok: false, value: this.ERR_SESSION_ENDED };
    }
    if (caller !== session.user && caller !== session.stationOwner) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    const totalCost = session.partialPayments.reduce((a, b) => a + b, 0);
    const fee = (totalCost * this.state.feePercentage) / 10000;
    const netToOwner = totalCost - fee;
    // Mock transfers
    this.mockTransferTokens(netToOwner, "contract", session.stationOwner, "end");
    this.mockTransferTokens(fee, "contract", this.state.owner, "fee");
    session.endBlock = this.state.blockHeight;
    session.paidAmount = totalCost;
    session.active = false;
    this.state.chargingSessions.set(sessionId, session);
    this.state.totalProcessed += totalCost;
    return { ok: true, value: totalCost };
  }

  disputeSession(caller: string, sessionId: number, reason: string, claimedKwh: number): ClarityResponse<boolean> {
    if (this.state.paused) {
      return { ok: false, value: this.ERR_PAUSED };
    }
    const session = this.state.chargingSessions.get(sessionId);
    if (!session) {
      return { ok: false, value: this.ERR_INVALID_SESSION };
    }
    if (session.active) {
      return { ok: false, value: this.ERR_SESSION_ACTIVE };
    }
    if (session.disputed) {
      return { ok: false, value: this.ERR_DISPUTE_EXISTS };
    }
    if (this.state.blockHeight - (session.endBlock ?? 0) >= this.DISPUTE_WINDOW) {
      return { ok: false, value: this.ERR_INVALID_PARAMS };
    }
    if (caller !== session.user) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    if (claimedKwh >= session.consumedKwh) {
      return { ok: false, value: this.ERR_INVALID_AMOUNT };
    }
    this.state.sessionDisputes.set(sessionId, {
      disputant: caller,
      reason,
      claimedKwh,
      resolved: false,
      resolutionAmount: null,
      resolutionBlock: null,
    });
    session.disputed = true;
    this.state.chargingSessions.set(sessionId, session);
    return { ok: true, value: true };
  }

  resolveDispute(caller: string, sessionId: number, resolutionAmount: number): ClarityResponse<boolean> {
    if (caller !== this.state.owner) {
      return { ok: false, value: this.ERR_UNAUTHORIZED };
    }
    const dispute = this.state.sessionDisputes.get(sessionId);
    if (!dispute) {
      return { ok: false, value: this.ERR_NO_DISPUTE };
    }
    if (dispute.resolved) {
      return { ok: false, value: this.ERR_DISPUTE_RESOLVED };
    }
    const session = this.state.chargingSessions.get(sessionId);
    if (!session) {
      return { ok: false, value: this.ERR_INVALID_SESSION };
    }
    const originalPaid = session.paidAmount;
    if (resolutionAmount >= originalPaid) {
      return { ok: false, value: this.ERR_INVALID_AMOUNT };
    }
    const refund = originalPaid - resolutionAmount;
    // Mock refund transfer
    this.mockTransferTokens(refund, session.stationOwner, session.user, "refund");
    dispute.resolved = true;
    dispute.resolutionAmount = resolutionAmount;
    dispute.resolutionBlock = this.state.blockHeight;
    this.state.sessionDisputes.set(sessionId, dispute);
    session.paidAmount = resolutionAmount;
    session.disputed = false;
    this.state.chargingSessions.set(sessionId, session);
    this.state.totalProcessed -= refund; // Adjust total processed
    return { ok: true, value: true };
  }

  getSessionDetails(sessionId: number): ClarityResponse<ChargingSession | null> {
    return { ok: true, value: this.state.chargingSessions.get(sessionId) ?? null };
  }

  getTotalProcessed(): ClarityResponse<number> {
    return { ok: true, value: this.state.totalProcessed };
  }
}

// Test setup
const accounts = {
  deployer: "deployer",
  user: "wallet_1",
  stationOwner: "wallet_2",
  unauthorized: "wallet_3",
};

describe("PaymentProcessor Contract", () => {
  let contract: PaymentProcessorMock;

  beforeEach(() => {
    contract = new PaymentProcessorMock();
    vi.resetAllMocks();
  });

  it("should allow owner to pause and unpause the contract", () => {
    const pauseResult = contract.setPaused(accounts.deployer, true);
    expect(pauseResult).toEqual({ ok: true, value: true });

    const startDuringPause = contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    expect(startDuringPause).toEqual({ ok: false, value: 108 });

    const unpauseResult = contract.setPaused(accounts.deployer, false);
    expect(unpauseResult).toEqual({ ok: true, value: true });
  });

  it("should prevent non-owner from pausing", () => {
    const pauseResult = contract.setPaused(accounts.unauthorized, true);
    expect(pauseResult).toEqual({ ok: false, value: 100 });
  });

  it("should start a new charging session", () => {
    const startResult = contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    expect(startResult).toEqual({ ok: true, value: 1 });

    const session = contract.getSessionDetails(1).value as ChargingSession;
    expect(session.user).toBe(accounts.user);
    expect(session.stationOwner).toBe(accounts.stationOwner);
    expect(session.active).toBe(true);
    expect(session.consumedKwh).toBe(0);
  });

  it("should update consumption in active session", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    const updateResult = contract.updateConsumption(accounts.stationOwner, 1, 5);
    expect(updateResult).toEqual({ ok: true, value: 50 }); // 5 kWh * 10 price

    const session = contract.getSessionDetails(1).value as ChargingSession;
    expect(session.consumedKwh).toBe(5);
    expect(session.partialPayments).toEqual([50]);
  });

  it("should prevent update from unauthorized caller", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    const updateResult = contract.updateConsumption(accounts.unauthorized, 1, 5);
    expect(updateResult).toEqual({ ok: false, value: 100 });
  });

  it("should end session and process payment", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    contract.updateConsumption(accounts.stationOwner, 1, 5);
    contract.updateConsumption(accounts.stationOwner, 1, 3);

    const endResult = contract.endSession(accounts.stationOwner, 1);
    expect(endResult).toEqual({ ok: true, value: 80 }); // 8 kWh * 10 = 80

    const session = contract.getSessionDetails(1).value as ChargingSession;
    expect(session.active).toBe(false);
    expect(session.paidAmount).toBe(80);
    expect(contract.getTotalProcessed()).toEqual({ ok: true, value: 80 });
  });

  it("should allow user to dispute ended session within window", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    contract.updateConsumption(accounts.stationOwner, 1, 10);
    contract.endSession(accounts.stationOwner, 1);

    const disputeResult = contract.disputeSession(accounts.user, 1, "Overcharged", 5);
    expect(disputeResult).toEqual({ ok: true, value: true });

    const session = contract.getSessionDetails(1).value as ChargingSession;
    expect(session.disputed).toBe(true);
  });

  it("should prevent dispute after window", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    contract.updateConsumption(accounts.stationOwner, 1, 10);
    contract.endSession(accounts.stationOwner, 1);

    contract.incrementBlockHeight(145); // Past window

    const disputeResult = contract.disputeSession(accounts.user, 1, "Overcharged", 5);
    expect(disputeResult).toEqual({ ok: false, value: 109 });
  });

  it("should allow owner to resolve dispute", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    contract.updateConsumption(accounts.stationOwner, 1, 10);
    contract.endSession(accounts.stationOwner, 1);
    contract.disputeSession(accounts.user, 1, "Overcharged", 5);

    const resolveResult = contract.resolveDispute(accounts.deployer, 1, 50); // Resolve to 5 kWh * 10 = 50
    expect(resolveResult).toEqual({ ok: true, value: true });

    const session = contract.getSessionDetails(1).value as ChargingSession;
    expect(session.disputed).toBe(false);
    expect(session.paidAmount).toBe(50);
    expect(contract.getTotalProcessed()).toEqual({ ok: true, value: 50 }); // Adjusted
  });

  it("should prevent non-owner from resolving dispute", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    contract.updateConsumption(accounts.stationOwner, 1, 10);
    contract.endSession(accounts.stationOwner, 1);
    contract.disputeSession(accounts.user, 1, "Overcharged", 5);

    const resolveResult = contract.resolveDispute(accounts.unauthorized, 1, 50);
    expect(resolveResult).toEqual({ ok: false, value: 100 });
  });

  it("should handle max partial payments limit", () => {
    contract.startSession(accounts.user, accounts.stationOwner, "region1", 10);
    for (let i = 0; i < 10; i++) {
      contract.updateConsumption(accounts.stationOwner, 1, 1);
    }
    const excessUpdate = contract.updateConsumption(accounts.stationOwner, 1, 1);
    expect(excessUpdate).toEqual({ ok: false, value: 109 });
  });
});