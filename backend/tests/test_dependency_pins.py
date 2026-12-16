"""依存の版の固定（backend/constraints.txt）が外れないことを固定する。

版を固定しないと、ライブラリの新版が出た日に、何も変えていない CI が落ち、本番の挙動も変わる
（INC-2026-10-02-1・INC-2026-12-14-1）。
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
REPO = BACKEND.parent


def _normalize(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def test_every_direct_dependency_is_pinned():
    lines = (BACKEND / "constraints.txt").read_text(encoding="utf-8").splitlines()
    pins = [line for line in lines if line.strip() and not line.startswith("#")]
    assert all(re.fullmatch(r"[A-Za-z0-9._-]+==[^\s=]+", pin) for pin in pins)
    pinned = {_normalize(pin.split("==")[0]) for pin in pins}

    project = tomllib.loads((BACKEND / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    direct = [*project["dependencies"], *project["optional-dependencies"]["dev"]]
    names = {_normalize(re.match(r"[A-Za-z0-9._-]+", dep).group()) for dep in direct}
    assert names - pinned == set()


def test_ci_docker_and_cloud_install_with_the_pins():
    for path, pattern in (
        (REPO / ".github" / "workflows" / "ci.yml", r"pip install -e .*"),
        (BACKEND / "Dockerfile", r"RUN pip install .*"),
        (REPO / ".claude" / "hooks" / "cloud-setup.sh", r"pip install -q -e .*"),
    ):
        commands = re.findall(pattern, path.read_text(encoding="utf-8"))
        assert commands, path
        assert all("-c constraints.txt" in command for command in commands), path
