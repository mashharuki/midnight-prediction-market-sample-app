import { beforeEach, describe, expect, it } from "vitest";
import {
  MarketPhase,
  PredictionMarketSimulator,
  Team,
} from "./prediction-market-simulator.js";

describe("private football prediction market", () => {
  let market: PredictionMarketSimulator;

  beforeEach(async () => {
    market = await PredictionMarketSimulator.create();
    await market.addActor("alice", 2);
    await market.addActor("bob", 3);
  });

  it("commits public stake while keeping team out of team pools", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    const state = await market.commit("alice", 100n);
    expect(state.phase).toBe(MarketPhase.open);
    expect(state.participant_count).toBe(1n);
    expect(state.total_pool).toBe(100n);
    expect(state.amber_foxes_pool).toBe(0n);
  });

  it("rejects duplicate and out-of-range commitments", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    await market.commit("alice", 100n);
    await expect(market.commit("alice", 100n)).rejects.toThrow();
    market.setPrediction("bob", Team.cedar_owls, 1n, 12);
    await expect(market.commit("bob", 1n)).rejects.toThrow();
  });

  it("allows only the administrator to advance phases", async () => {
    await expect(market.closePredictions("alice")).rejects.toThrow();
    expect((await market.closePredictions()).phase).toBe(MarketPhase.reveal);
    await expect(market.closeReveal("bob")).rejects.toThrow();
    expect((await market.closeReveal()).phase).toBe(
      MarketPhase.awaiting_result,
    );
  });

  it("rejects operations outside their phase and backward transitions", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    await expect(market.reveal("alice")).rejects.toThrow();
    await market.commit("alice", 100n);
    await expect(market.claim("alice", 100n)).rejects.toThrow();
    await market.closePredictions();
    await expect(market.commit("alice", 100n)).rejects.toThrow();
    await expect(market.closePredictions()).rejects.toThrow();
    await expect(market.reveal("bob")).rejects.toThrow();
  });

  it("reveals committed predictions into team pools", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    market.setPrediction("bob", Team.cedar_owls, 200n, 12);
    await market.commit("alice", 100n);
    await market.commit("bob", 200n);
    await market.closePredictions();
    await market.reveal("alice");
    const state = await market.reveal("bob");
    expect(state.revealed_count).toBe(2n);
    expect(state.amber_foxes_pool).toBe(100n);
    expect(state.cedar_owls_pool).toBe(200n);
    await expect(market.reveal("alice")).rejects.toThrow();
  });

  it("allows only the administrator to resolve", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    await market.commit("alice", 100n);
    await market.closePredictions();
    await market.reveal("alice");
    await market.closeReveal();
    await expect(market.resolve(Team.amber_foxes, "bob")).rejects.toThrow();
  });

  it("rejects a modified private prediction", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    await market.commit("alice", 100n);
    await market.closePredictions();
    market.setPrediction("alice", Team.cedar_owls, 100n, 99);
    await expect(market.reveal("alice")).rejects.toThrow();
  });

  it("rejects resolving an outcome with no revealed pool", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    await market.commit("alice", 100n);
    await market.closePredictions();
    await market.reveal("alice");
    await market.closeReveal();
    await expect(market.resolve(Team.meadow_bears)).rejects.toThrow();
  });

  it("pays floor-rounded pari-mutuel rewards exactly once", async () => {
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    market.setPrediction("bob", Team.cedar_owls, 200n, 12);
    await market.commit("alice", 100n);
    await market.commit("bob", 200n);
    await market.closePredictions();
    await market.reveal("alice");
    await market.reveal("bob");
    await market.closeReveal();
    await market.resolve(Team.amber_foxes);
    await expect(market.claim("alice", 299n)).rejects.toThrow();
    const state = await market.claim("alice", 300n);
    expect(state.total_claimed_rewards).toBe(300n);
    await expect(market.claim("alice", 300n)).rejects.toThrow();
    await expect(market.claim("bob", 300n)).rejects.toThrow();
  });

  it("floor-rounds multiple winners without exceeding the pool", async () => {
    await market.addActor("carol", 4);
    market.setPrediction("alice", Team.amber_foxes, 100n, 11);
    market.setPrediction("bob", Team.amber_foxes, 200n, 12);
    market.setPrediction("carol", Team.cedar_owls, 100n, 13);
    await market.commit("alice", 100n);
    await market.commit("bob", 200n);
    await market.commit("carol", 100n);
    await market.closePredictions();
    await market.reveal("alice");
    await market.reveal("bob");
    await market.reveal("carol");
    await market.closeReveal();
    await market.resolve(Team.amber_foxes);
    await market.claim("alice", 133n);
    const state = await market.claim("bob", 266n);
    expect(state.total_claimed_rewards).toBe(399n);
    expect(state.total_claimed_rewards).toBeLessThanOrEqual(state.total_pool);
  });
});
