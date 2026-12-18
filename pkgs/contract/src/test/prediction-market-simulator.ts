import {
  type ChargedState,
  type CircuitContext,
  createCircuitContext,
  createConstructorContext,
  type EncodedZswapLocalState,
  sampleContractAddress,
} from "@midnight-ntwrk/compact-runtime";
import {
  Contract,
  type Ledger,
  ledger,
  MarketPhase,
  Team,
  type Witnesses,
} from "../managed/prediction-market/contract/index.js";
import {
  createInitialPredictionMarketPrivateState,
  type PredictionMarketPrivateState,
  predictionMarketWitnesses,
} from "../prediction-market-witnesses.js";

type Actor = {
  privateState: PredictionMarketPrivateState;
  zswapState: EncodedZswapLocalState;
};

export { MarketPhase, Team };

export class PredictionMarketSimulator {
  private readonly contract: Contract<PredictionMarketPrivateState>;
  private readonly actors = new Map<string, Actor>();
  private sharedState: ChargedState;
  private readonly contractAddress = sampleContractAddress();

  private constructor(
    contract: Contract<PredictionMarketPrivateState>,
    sharedState: ChargedState,
  ) {
    this.contract = contract;
    this.sharedState = sharedState;
  }

  // Compact 0.37 の生成コードは非同期（Promise を返す）なので、初期化も await する
  static async create(
    adminSecret = new Uint8Array(32).fill(1),
  ): Promise<PredictionMarketSimulator> {
    const contract = new Contract<PredictionMarketPrivateState>(
      predictionMarketWitnesses as unknown as Witnesses<PredictionMarketPrivateState>,
    );
    const admin = createInitialPredictionMarketPrivateState(adminSecret);
    const initial = await contract.initialState(
      createConstructorContext(admin, "0".repeat(64)),
    );
    const sim = new PredictionMarketSimulator(
      contract,
      initial.currentContractState.data,
    );
    sim.actors.set("admin", {
      privateState: initial.currentPrivateState,
      zswapState: initial.currentZswapLocalState,
    });
    return sim;
  }

  async addActor(name: string, secretByte: number): Promise<void> {
    const privateState = createInitialPredictionMarketPrivateState(
      new Uint8Array(32).fill(secretByte),
    );
    const initial = await this.contract.initialState(
      createConstructorContext(privateState, "0".repeat(64)),
    );
    this.actors.set(name, {
      privateState,
      zswapState: initial.currentZswapLocalState,
    });
  }

  getLedger(): Ledger {
    return ledger(this.sharedState);
  }

  private actor(name: string): Actor {
    const actor = this.actors.get(name);
    if (!actor) throw new Error(`Unknown actor: ${name}`);
    return actor;
  }

  private context(
    name: string,
    circuitId: string,
  ): CircuitContext<PredictionMarketPrivateState> {
    const actor = this.actor(name);
    // runtime 0.22 では引数がオブジェクト形式になった
    return createCircuitContext({
      circuitId,
      contractAddress: this.contractAddress,
      coinPublicKeyOrZswapState: actor.zswapState,
      contractState: this.sharedState,
      privateState: actor.privateState,
    });
  }

  private async apply(
    name: string,
    pending: Promise<{ context: CircuitContext<PredictionMarketPrivateState> }>,
  ): Promise<Ledger> {
    const result = await pending;
    // runtime 0.22 では呼び出し中の状態が callContext の中に入った
    const call = result.context.callContext;
    const actor = this.actor(name);
    this.actors.set(name, {
      privateState: call.currentPrivateState ?? actor.privateState,
      zswapState: call.currentZswapLocalState ?? actor.zswapState,
    });
    this.sharedState = call.currentQueryContext.state;
    return this.getLedger();
  }

  setPrediction(
    name: string,
    team: Team,
    stake: bigint,
    saltByte: number,
  ): void {
    const actor = this.actor(name);
    actor.privateState = {
      ...actor.privateState,
      selectedTeam: team,
      stake,
      salt: new Uint8Array(32).fill(saltByte),
    };
  }

  commit(name: string, stake: bigint): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.commit_prediction(
        this.context(name, "commit_prediction"),
        stake,
      ),
    );
  }

  reveal(name: string): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.reveal_prediction(
        this.context(name, "reveal_prediction"),
      ),
    );
  }

  closePredictions(name = "admin"): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.close_predictions(
        this.context(name, "close_predictions"),
      ),
    );
  }

  closeReveal(name = "admin"): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.close_reveal(
        this.context(name, "close_reveal"),
      ),
    );
  }

  resolve(winner: Team, name = "admin"): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.resolve_market(
        this.context(name, "resolve_market"),
        winner,
      ),
    );
  }

  claim(name: string, reward: bigint): Promise<Ledger> {
    return this.apply(
      name,
      this.contract.impureCircuits.claim_reward(
        this.context(name, "claim_reward"),
        reward,
      ),
    );
  }
}
