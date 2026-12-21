"""alembic のマイグレーションが、不正なエスケープの警告なしにコンパイルできること。

Python 3.12 以降は SyntaxWarning（3.11 は DeprecationWarning）になり、将来の版ではエラーになる。
"""

from __future__ import annotations

import warnings
from pathlib import Path

import pytest

VERSIONS = sorted((Path(__file__).resolve().parents[1] / "alembic" / "versions").glob("*.py"))


@pytest.mark.parametrize("path", VERSIONS, ids=lambda path: path.stem)
def test_migration_compiles_without_warnings(path: Path) -> None:
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        compile(path.read_bytes(), str(path), "exec")


def test_0024_contact_filter_regex_keeps_single_backslash() -> None:
    """エスケープの直し方で、DB へ送る正規表現が変わっていないこと。"""
    path = next(p for p in VERSIONS if p.stem.startswith("0024_"))
    namespace: dict[str, object] = {}
    exec(compile(path.read_bytes(), str(path), "exec"), namespace)  # noqa: S102 -- 自リポジトリのファイル
    executed: list[str] = []

    class _Recorder:
        def __getattr__(self, name: str):
            return lambda *args, **kwargs: executed.append(args[0]) if name == "execute" else None

    namespace["op"] = _Recorder()
    namespace["upgrade"]()  # type: ignore[operator]

    expected = r"r.comment !~* '(https?://|www\.|@|[0-9]{2,4}-?[0-9]{2,4}-?[0-9]{3,4})'"
    assert any(expected in sql for sql in executed)
