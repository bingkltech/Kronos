"""
src/quant/alpha/contracts.py — Ring 0 (CORE_PHYSICS) 5-Ring Architecture Manifest & Design-by-Contract Kernel.

Mechanically enforces BOT-13's Option B Dual-Engine separation:
  - Ring 0 (CORE_PHYSICS): Immutable math, schemas, candle loader, paper broker, safety walls.
  - Ring 1 (GOVERNOR / Universal Eye): Watches all fleet bots; outputs risk multipliers. Zero trade execution.
  - Ring 2 (PRO_TRADER / All-Bots-Combined): Synthesizes fleet learnings + evolved genome into paper execution.
  - Ring 3 (LEGACY_ARCHIVE): Quarantined paused Neural Arena & R&D modules. Never imported by Rings 0, 1, or 2.
  - Ring 4 (ORCHESTRATOR / FACADE): Runtime worker and package facade.
"""

from __future__ import annotations

import ast
from decimal import Decimal, ROUND_HALF_UP
import os
from typing import Any, Dict, FrozenSet, List, Tuple


Q4 = Decimal("0.0001")
Q2 = Decimal("0.01")
ZERO = Decimal("0.0000")
MAX_ALLOC_MULTIPLIER = Decimal("1.3500")


class AlphaContractViolationError(ValueError):
    """Raised when a formal AST ring boundary, air-gap, or financial contract invariant is violated."""


RING_NAMES: Dict[int, str] = {
    0: "CORE_PHYSICS",
    1: "GOVERNOR",
    2: "PRO_TRADER",
    3: "LEGACY_ARCHIVE",
    4: "ORCHESTRATOR",
}

ALPHA_MODULE_RINGS: Dict[str, int] = {
    # Ring 0: Immutable Core Physics & Shared Primitives
    "schemas": 0,
    "contracts": 0,
    "candle_loader": 0,
    "safety_wrapper": 0,
    "realistic_paper_broker": 0,
    "alpha_replay_buffer": 0,
    # Ring 1: Universal Eye (Fleet Governor)
    "sovereign_learner": 1,
    "fleet_meta_labeler": 1,
    "experience_recorder": 1,
    "shadow_audit": 1,
    "fleet_knowledge_loader": 1,
    # Ring 2: Pro Trader (All-Bots-Combined Execution Engine)
    "fleet_consensus": 2,
    "genome_evolver": 2,
    "sleeve1_paper_engine": 2,
    # Ring 3: Quarantined Legacy & Off-Path R&D
    "policy_value_net": 3,
    "self_play_gym": 3,
    "alpha_arena": 3,
    "meta_labeler": 3,
    "alpha_ai_router": 3,
    # Ring 4: Orchestrator & Package Facade
    "alpha_runtime_worker": 4,
    "__init__": 4,
}

ALLOWED_RING_IMPORTS: Dict[int, FrozenSet[int]] = {
    0: frozenset({0}),
    1: frozenset({0, 1}),
    2: frozenset({0, 1, 2}),
    3: frozenset({0, 1, 3}),
    4: frozenset({0, 1, 2, 3, 4}),
}

BANNED_LIVE_EXECUTION_SYMBOLS: FrozenSet[str] = frozenset({
    "submit_live_bracket_order",
    "futures_create_order",
    "create_order",
})


def verify_multiplier_contract(
    val: Decimal,
    min_val: Decimal = ZERO,
    max_val: Decimal = MAX_ALLOC_MULTIPLIER,
) -> Decimal:
    """
    Post-condition contract for every BOT-13 risk/sizing multiplier:
      - Strictly `decimal.Decimal` (never IEEE-754 float)
      - Strictly finite (never NaN / Inf)
      - Strictly bounded within `[min_val, max_val]`
      - Quantized to Q4 (`0.0001`, ROUND_HALF_UP)
    """
    if not isinstance(val, Decimal):
        raise AlphaContractViolationError(
            f"Multiplier contract requires Decimal, got {type(val).__name__}: {val!r}"
        )
    if val.is_nan() or val.is_infinite():
        raise AlphaContractViolationError(f"Multiplier contract rejects non-finite value: {val!r}")
    if val < min_val or val > max_val:
        raise AlphaContractViolationError(
            f"Multiplier {val} violates bounds [{min_val}, {max_val}]"
        )
    return val.quantize(Q4, rounding=ROUND_HALF_UP)


def verify_ast_source_for_ring(module_name: str, source: str, ring: int) -> List[str]:
    """
    Static AST verifier for a single module's source code against `ALLOWED_RING_IMPORTS[ring]`
    and the PC-only live-execution air-gap ban. Returns a list of violation messages.
    """
    violations: List[str] = []
    tree = ast.parse(source, filename=f"{module_name}.py")
    allowed = ALLOWED_RING_IMPORTS[ring]

    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod.startswith("src.quant.alpha."):
                target = mod.split(".")[3]
                if target not in ALPHA_MODULE_RINGS:
                    violations.append(
                        f"UNREGISTERED_ALPHA_MODULE: {module_name} imports unknown src.quant.alpha.{target}"
                    )
                else:
                    target_ring = ALPHA_MODULE_RINGS[target]
                    if target_ring not in allowed:
                        violations.append(
                            f"RING_VIOLATION: {module_name} (Ring {ring} {RING_NAMES[ring]}) "
                            f"imported {target} (Ring {target_ring} {RING_NAMES[target_ring]})"
                        )
            elif mod == "src.quant.alpha":
                for alias in node.names:
                    target = alias.name
                    if target in ALPHA_MODULE_RINGS:
                        target_ring = ALPHA_MODULE_RINGS[target]
                        if target_ring not in allowed:
                            violations.append(
                                f"RING_VIOLATION: {module_name} (Ring {ring} {RING_NAMES[ring]}) "
                                f"imported {target} (Ring {target_ring} {RING_NAMES[target_ring]})"
                            )
            elif mod.startswith("binance.client"):
                violations.append(
                    f"AIRGAP_VIOLATION: {module_name} imports live client module `{mod}`"
                )
            for alias in node.names:
                if alias.name in BANNED_LIVE_EXECUTION_SYMBOLS:
                    violations.append(
                        f"AIRGAP_VIOLATION: {module_name} imports banned live execution symbol `{alias.name}`"
                    )
        elif isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                if name.startswith("src.quant.alpha."):
                    target = name.split(".")[3]
                    if target not in ALPHA_MODULE_RINGS:
                        violations.append(
                            f"UNREGISTERED_ALPHA_MODULE: {module_name} imports unknown {name}"
                        )
                    else:
                        target_ring = ALPHA_MODULE_RINGS[target]
                        if target_ring not in allowed:
                            violations.append(
                                f"RING_VIOLATION: {module_name} (Ring {ring} {RING_NAMES[ring]}) "
                                f"imported {target} (Ring {target_ring} {RING_NAMES[target_ring]})"
                            )
                elif name.startswith("binance.client"):
                    violations.append(
                        f"AIRGAP_VIOLATION: {module_name} imports live client module `{name}`"
                    )
        elif isinstance(node, ast.Call):
            fn_name = ""
            if isinstance(node.func, ast.Name):
                fn_name = node.func.id
            elif isinstance(node.func, ast.Attribute):
                fn_name = node.func.attr
            if fn_name in BANNED_LIVE_EXECUTION_SYMBOLS:
                violations.append(
                    f"AIRGAP_VIOLATION: {module_name} calls banned live execution symbol `{fn_name}`"
                )
    return violations


def verify_alpha_ast_boundaries(alpha_pkg_dir: str = "src/quant/alpha") -> Dict[str, Any]:
    """
    Parses every `.py` module in `src/quant/alpha` and enforces the 5-Ring DAG + Air-Gap Law.
    Raises `AlphaContractViolationError` if any unregistered module, forbidden cross-ring import,
    or live order-submission call is detected.
    """
    if not os.path.isdir(alpha_pkg_dir):
        raise AlphaContractViolationError(f"Alpha package directory not found: {alpha_pkg_dir}")

    checked_modules: List[Tuple[str, int]] = []
    all_violations: List[str] = []

    for fname in sorted(os.listdir(alpha_pkg_dir)):
        if not fname.endswith(".py"):
            continue
        mod_name = fname[:-3]
        if mod_name not in ALPHA_MODULE_RINGS:
            all_violations.append(
                f"UNREGISTERED_MODULE: `{fname}` is not assigned a ring in ALPHA_MODULE_RINGS"
            )
            continue
        ring = ALPHA_MODULE_RINGS[mod_name]
        fpath = os.path.join(alpha_pkg_dir, fname)
        with open(fpath, "r", encoding="utf-8") as f:
            src = f.read()
        checked_modules.append((mod_name, ring))
        all_violations.extend(verify_ast_source_for_ring(mod_name, src, ring))

    if all_violations:
        raise AlphaContractViolationError(
            "BOT-13 AST Ring / Air-Gap Boundary Proof FAILED:\n  - "
            + "\n  - ".join(all_violations)
        )

    ring_counts: Dict[str, int] = {}
    for _, r in checked_modules:
        key = f"Ring {r} ({RING_NAMES[r]})"
        ring_counts[key] = ring_counts.get(key, 0) + 1

    return {
        "passed": True,
        "modules_verified": len(checked_modules),
        "ring_counts": ring_counts,
        "violations": [],
    }
