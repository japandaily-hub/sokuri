"""Ops cron の途切れ検知（scripts/ops_jobs.py `_check_schedule_gap`）。

2 度の誤報ループの再発防止:
- INC-2026-09-11-1: 「直近24時間に失敗があった」を要対応に積み、daily の失敗が翌日の失敗を生んだ。
- INC-2026-12-05-1: 「成功が24時間で3回未満」を要対応にしており、GitHub の間引きで毎日誤報になった。
  daily 自身の失敗は成功に数えられないため、一度落ちると翌日も落ちやすかった。
判定は「実行（成否を問わない）どうしの空き時間」だけで行うことを固定する。
"""

from __future__ import annotations

import os
import sys
import time

import pytest

SCRIPTS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import ops_jobs  # noqa: E402


def _run(conclusion: str, hours_ago: float) -> dict:
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - hours_ago * 3600))
    return {"created_at": created, "status": "completed", "conclusion": conclusion}


@pytest.fixture
def github(monkeypatch):
    """GitHub API の応答（schedule 実行の履歴）を差し替える。"""

    def _set(runs: list[dict]) -> None:
        monkeypatch.setattr(ops_jobs, "GITHUB_TOKEN", "test-token")
        monkeypatch.setattr(ops_jobs, "http", lambda *a, **kw: (200, {"workflow_runs": runs}))

    return _set


def test_sparse_schedule_is_not_actionable(github):
    """GitHub の間引きで 1 日 1 回しか起動していなくても誤報にしない（2026-12 の実測）。"""
    github([_run("success", 15), _run("success", 41)])
    assert ops_jobs._check_schedule_gap() == []


def test_longest_observed_gap_is_not_actionable(github):
    """実測の最長の空き（26.4 時間）では鳴らさない。"""
    github([_run("success", 26.5)])
    assert ops_jobs._check_schedule_gap() == []


def test_past_failures_do_not_feed_back(github):
    """前日までの daily が失敗していても、起動していれば要対応にしない（自己増殖ループの防止）。"""
    github([_run("failure", h) for h in (6, 24, 30, 48)])
    assert ops_jobs._check_schedule_gap() == []


def test_stopped_schedule_is_detected(github):
    """本来の目的: 長時間途切れていたら検知する。実行中の自分自身は前回の実行に数えない。"""
    myself = {**_run("", 0), "status": "in_progress", "conclusion": None}
    github([myself, _run("success", 40), _run("success", 50)])
    problems = ops_jobs._check_schedule_gap()
    assert len(problems) == 1 and "途切れて" in problems[0]


def test_gap_is_detected_even_if_another_run_came_first_after_resuming(github):
    """再開後の最初の実行が hourly でも、その後の daily が途切れを検知する。"""
    github([_run("success", h) for h in (12, 84, 90)])
    problems = ops_jobs._check_schedule_gap()
    assert len(problems) == 1 and "72 時間" in problems[0]


def test_old_gap_is_not_reported_forever(github):
    """再開から日が経った途切れを毎日通知し続けない。"""
    github([_run("success", h) for h in (12, 31, 103)])
    assert ops_jobs._check_schedule_gap() == []


@pytest.mark.parametrize(("hours", "expected"), [(35.9, 0), (36.1, 1)])
def test_threshold_boundary(github, hours, expected):
    github([_run("success", hours)])
    assert len(ops_jobs._check_schedule_gap()) == expected


@pytest.mark.parametrize("conclusion", ["cancelled", "skipped"])
def test_runs_that_did_nothing_are_not_counted(github, conclusion):
    github([_run(conclusion, 5), _run("success", 40)])
    assert len(ops_jobs._check_schedule_gap()) == 1


def test_broken_timestamp_is_ignored(github):
    github([{**_run("success", 1), "created_at": None}, _run("success", 5)])
    assert ops_jobs._check_schedule_gap() == []


def test_no_history_is_held(github):
    github([])
    assert ops_jobs._check_schedule_gap() == []


def test_unavailable_history_is_reported(monkeypatch):
    monkeypatch.setattr(ops_jobs, "GITHUB_TOKEN", "test-token")
    monkeypatch.setattr(ops_jobs, "http", lambda *a, **kw: (500, None))
    assert any("取得できません" in p for p in ops_jobs._check_schedule_gap())


def test_missing_token_is_reported(monkeypatch):
    monkeypatch.setattr(ops_jobs, "GITHUB_TOKEN", "")
    problems = ops_jobs._check_schedule_gap()
    assert problems and "GITHUB_TOKEN" in problems[0]


# ──────────────── アラート宛先の照合（INC-2026-09-11-3） ────────────────


def test_alert_recipients_must_include_admins():
    """管理者が宛先に無ければ要対応（失敗だけ届き復旧が別受信箱＝未解決に見える）。"""
    problems = ops_jobs.check_alert_recipients({"admin@example.com"}, "ops@example.com")
    assert problems and "ALERT_EMAILS" in problems[0]
    assert "admin@example.com" not in problems[0]  # アドレスは通知文に出さない


def test_alert_recipients_ok_when_admin_included():
    assert ops_jobs.check_alert_recipients({"Admin@example.com"}, "ops@example.com, admin@example.com") == []


def test_alert_recipients_reports_empty_destination():
    problems = ops_jobs.check_alert_recipients({"admin@example.com"}, "")
    assert problems and "未設定" in problems[0]


def test_alert_recipients_silent_without_admins():
    assert ops_jobs.check_alert_recipients(set(), "") == []
