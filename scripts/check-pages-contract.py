"""Feed a real FastAPI response with deterministic upstreams to the Pages client."""

from pathlib import Path
import os
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT / "backend")
sys.path.insert(0, str(ROOT / "backend"))
from tests.test_evaluation_quality_gate import EvaluationQualityGateTests


if __name__ == "__main__":
    case = EvaluationQualityGateTests("test_all_official_inputs_allow_a_normal_verdict")
    case.setUp()
    with case.client:
        response = case.official_response()
        response.raise_for_status()
        subprocess.run(
            ["node", str(ROOT / "pages/tests/contracts/backend-response.mjs")],
            input=response.content,
            check=True,
        )
