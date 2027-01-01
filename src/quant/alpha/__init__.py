"""
src/quant/alpha/__init__.py — Kronos Autonomous Agent ALPHA (`BOT-13`) Package (5-Ring Option B Architecture).

5-Ring AST-Enforced Dual-Engine Architecture (see `docs/ALPHA_FORMAL_SPEC.md`):
- Ring 0 (CORE_PHYSICS): schemas, contracts, candle_loader, safety_wrapper, realistic_paper_broker, alpha_replay_buffer.
- Ring 1 (GOVERNOR / Universal Eye): sovereign_learner (Primary Bayesian Meta-Allocator V3),
  fleet_meta_labeler (23D Calibrated Meta-Labeler), experience_recorder, shadow_audit, fleet_knowledge_loader.
- Ring 2 (PRO_TRADER / All-Bots-Combined Engine): fleet_consensus (Multi-Archetype Fusion + 4h Contagion Shield),
  genome_evolver (Dynamic 4-Primitive Evolver), sleeve1_paper_engine (24/7 Realistic Paper Trader).
- Ring 3 (LEGACY_ARCHIVE / Quarantined R&D): policy_value_net, self_play_gym, alpha_arena, meta_labeler, alpha_ai_router.
- Ring 4 (ORCHESTRATOR / FACADE): alpha_runtime_worker, __init__.

Strictly air-gapped from live NEON execution (`KRONOS_INSTANCE_TAG=PC`).
"""

from src.quant.alpha.schemas import (
    ACTION_DIM,
    AlphaAction,
    AlphaGenerationManifest,
    AlphaMessage,
    AlphaStateTensor,
    FleetTradeRecord,
    GenerationStatus,
    MarketEpisodeCluster,
    MessageCategory,
    MessageSeverity,
    OrderBookLevel,
    PROVENANCE_WEIGHTS,
    PaperFillResult,
    ParitySnapshot,
    STATE_DIM,
    TradeProvenance,
)
from src.quant.alpha.realistic_paper_broker import (
    PaperBrokerConfig,
    RealisticPaperBroker,
    walk_order_book,
)
from src.quant.alpha.alpha_replay_buffer import AlphaReplayBuffer
from src.quant.alpha.safety_wrapper import (
    AlphaImmutableSafetyWrapper,
    SafetyEnvelopeConfig,
    SafetyGateVerdict,
)
from src.quant.alpha.policy_value_net import (
    AlphaPolicyValueNet,
    PolicyValueInference,
)
from src.quant.alpha.alpha_arena import (
    AlphaSelfPlayArena,
    ArenaJudgeConfig,
    ArenaMatchResult,
    FoldJudgeScore,
    compute_elo_update,
    score_generation_on_fold,
)
from src.quant.alpha.alpha_ai_router import (
    AIRouterConfig,
    AlphaAIRouter,
    ProviderRateLimitError,
)
from src.quant.alpha.experience_recorder import AlphaExperienceRecorder
from src.quant.alpha.fleet_knowledge_loader import (
    compact_knowledge_for_prompt,
    load_fleet_knowledge_digest,
)
from src.quant.alpha.candle_loader import (
    DEFAULT_GYM_CRYPTO_SYMBOLS,
    RealCandleBar,
    load_real_binance_candles,
)
from src.quant.alpha.contracts import (
    ALPHA_MODULE_RINGS,
    AlphaContractViolationError,
    verify_alpha_ast_boundaries,
    verify_multiplier_contract,
)
from src.quant.alpha.fleet_consensus import FleetConsensusSynthesizer
from src.quant.alpha.self_play_gym import (
    AlphaZeroSelfPlayGym,
    OosGymEvalResult,
    SelfPlaySample,
)
from src.quant.alpha.sovereign_learner import (
    AlphaSovereignLearner,
    build_btc_regime_lookup,
    compute_btc_macro_regime,
    compute_vol_scaled_trend_signals,
)
from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader
from src.quant.alpha.shadow_audit import (
    audit_recorded_forward,
    audit_walk_forward_replay,
    build_shadow_audit_report,
)
from src.quant.alpha.meta_labeler import MetaLabelNet, run_meta_labeler_cycle
from src.quant.alpha.genome_evolver import (
    AlphaStrategyGenome,
    DynamicAlphaEvolver,
    default_baseline_genome,
)

__all__ = [
    "ACTION_DIM",
    "AIRouterConfig",
    "AlphaAIRouter",
    "AlphaAction",
    "AlphaExperienceRecorder",
    "AlphaSovereignLearner",
    "AlphaStrategyGenome",
    "AlphaZeroSelfPlayGym",
    "DynamicAlphaEvolver",
    "MetaLabelNet",
    "OosGymEvalResult",
    "SelfPlaySample",
    "Sleeve1PaperTrader",
    "audit_recorded_forward",
    "audit_walk_forward_replay",
    "build_btc_regime_lookup",
    "build_shadow_audit_report",
    "compact_knowledge_for_prompt",
    "compute_btc_macro_regime",
    "compute_vol_scaled_trend_signals",
    "default_baseline_genome",
    "load_fleet_knowledge_digest",
    "load_real_binance_candles",
    "run_meta_labeler_cycle",
    "AlphaGenerationManifest",
    "AlphaImmutableSafetyWrapper",
    "AlphaMessage",
    "AlphaPolicyValueNet",
    "AlphaReplayBuffer",
    "AlphaSelfPlayArena",
    "AlphaStateTensor",
    "ArenaJudgeConfig",
    "ArenaMatchResult",
    "FleetTradeRecord",
    "FoldJudgeScore",
    "GenerationStatus",
    "MarketEpisodeCluster",
    "MessageCategory",
    "MessageSeverity",
    "OrderBookLevel",
    "PROVENANCE_WEIGHTS",
    "PaperBrokerConfig",
    "PaperFillResult",
    "ParitySnapshot",
    "PolicyValueInference",
    "ProviderRateLimitError",
    "RealisticPaperBroker",
    "STATE_DIM",
    "SafetyEnvelopeConfig",
    "SafetyGateVerdict",
    "TradeProvenance",
    "compute_elo_update",
    "score_generation_on_fold",
    "walk_order_book",
]
