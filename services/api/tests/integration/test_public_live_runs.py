"""Public live investigations must never silently substitute recorded results."""

import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import BackgroundTasks
from fastapi.testclient import TestClient

from app.main import create_app
from app.providers.cpsc import CPSCRecallSource
from app.providers.errors import ProviderUnavailable


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(f"sqlite:///{tmp_path}/public.db")) as client:
        yield client


def imported(client, rows=b"REAL-1,2024-06-12,Store,Portable Power Bank,NEWDERY,ZHX-PB22\n"):
    response = client.post("/api/uploads/purchases", files={"file": (
        "purchase.csv",
        b"order_id,purchased_at,merchant,product_name,brand,model_number\n" + rows,
        "text/csv",
    )})
    assert response.status_code == 200
    return response.json()["purchase_ids"]


def test_public_live_run_does_not_fall_back_when_provider_disabled(client):
    response = client.post("/api/runs", json={
        "purchase_ids": imported(client), "mode": "live",
        "allow_recorded_fallback": False, "idempotency_key": "no-recording",
    })
    assert response.status_code == 200
    result = client.get(f"/api/runs/{response.json()['run_id']}").json()
    assert result["status"] == "failed"
    assert result["opportunities"] == []
    assert "replay" not in str(result["provider_modes"])
    assert [check["status"] for check in result["recall_checks"]] == ["source_unavailable"]


def test_batch_retains_completed_lookup_before_source_failure(tmp_path, monkeypatch):
    monkeypatch.setenv("CPSC_LIVE_ENABLED", "true")
    searched = []

    async def search(self, product):
        searched.append(product.product_name)
        if len(searched) == 2:
            raise ProviderUnavailable("Controlled failure")
        return []

    monkeypatch.setattr(CPSCRecallSource, "search", search)
    with TestClient(create_app(f"sqlite:///{tmp_path}/coverage.db")) as client:
        purchases = imported(client, b"".join(
            f"ORDER-{index},2024-06-12,Store,Product {index},Brand {index},TEST-123\n".encode()
            for index in range(3)
        ))
        admitted = client.post("/api/runs", json={
            "purchase_ids": purchases, "mode": "live", "allow_recorded_fallback": False,
            "idempotency_key": "partial-recall-coverage",
        })
        assert admitted.status_code == 200
        assert admitted.json()["recall_checks"] is None
        result = client.get(f"/api/runs/{admitted.json()['run_id']}").json()
    assert len(searched) == 2
    assert result["status"] == "partial"
    statuses = {check["product_name"]: check["status"] for check in result["recall_checks"]}
    assert statuses.pop(searched[0]) == "compared"
    assert statuses.pop(searched[1]) == "source_unavailable"
    assert list(statuses.values()) == ["not_completed"]


def test_batch_restores_completed_recall_checks_after_process_exit(tmp_path, monkeypatch):
    monkeypatch.setenv("CPSC_LIVE_ENABLED", "true")
    monkeypatch.setattr(BackgroundTasks, "add_task", lambda *args, **kwargs: None)
    url = f"sqlite:///{tmp_path}/interrupted-coverage.db"
    client = TestClient(create_app(url))
    purchases = imported(client, b"".join(
        f"ORDER-{index},2024-06-12,Store,Power Bank {index},NEWDERY,ZHX-PB22\n".encode()
        for index in range(3)
    ))
    admitted = client.post("/api/runs", json={
        "purchase_ids": purchases, "mode": "live", "allow_recorded_fallback": False,
        "idempotency_key": "interrupted-recall-coverage",
    })
    assert admitted.status_code == 200
    run_path = f"/api/runs/{admitted.json()['run_id']}"
    client.close()

    # Exit without running finally, after one match and one empty search were committed.
    script = """
import asyncio
import os
import sys
from app.agent.orchestrator import execute
from app.config import Settings
from app.db import database
from app.providers.cpsc import CPSCRecallSource, FixtureRecallSource

attempts = 0
async def search(self, product):
    global attempts
    attempts += 1
    if attempts == 1:
        return [record.model_copy(update={"mode": "live"}) for record in await FixtureRecallSource().search(product)]
    if attempts == 2:
        return []
    os._exit(9)

CPSCRecallSource.search = search
_, factory = database(sys.argv[1])
asyncio.run(execute(factory, sys.argv[2], Settings()))
"""
    execution = subprocess.run(
        [sys.executable, "-c", script, url, admitted.json()["run_id"]],
        env=os.environ | {"PYTHONPATH": str(Path(__file__).resolve().parents[2])},
        capture_output=True, text=True, timeout=10, check=False,
    )
    assert execution.returncode == 9, execution.stderr
    with TestClient(create_app(url)) as recovered:
        run = recovered.get(run_path).json()
        assert run["status"] == "partial"
        assert run["job"]["attempts"] == 1
        assert run["job"]["state"] == "interrupted"
        checks = run["recall_checks"]
        assert [check["status"] for check in checks] == ["compared", "compared", "not_completed"]
        assert checks[1]["comparisons"] == checks[2]["comparisons"] == []
        assert all(check["model_number"] == "ZHX-PB22" for check in checks)
        comparison, = checks[0]["comparisons"]
        assert comparison["status"] == "verified_match"
        evidence = recovered.get(f"/api/opportunities/{comparison['opportunity_id']}").json()
        assert evidence["source_id"] == comparison["notice"]
        assert evidence["product_id"] == checks[0]["product_id"]
        assert all("recall_check_checkpoint" not in event for event in recovered.get(f"{run_path}/events").json())


def test_public_live_run_rejects_synthetic_purchases(client):
    identifiers = client.post("/api/demo/reset").json()["purchase_ids"]
    result = client.post("/api/runs", json={
        "purchase_ids": identifiers, "mode": "live",
        "allow_recorded_fallback": False, "idempotency_key": "real-only",
    })
    assert result.status_code == 422


def test_fallback_policy_is_part_of_idempotent_input(client):
    identifiers = imported(client)
    request = {"purchase_ids": identifiers, "mode": "live", "idempotency_key": "policy"}
    assert client.post("/api/runs", json=request).status_code == 200
    assert client.post("/api/runs", json=request | {"allow_recorded_fallback": False}).status_code == 409


def test_real_team_admission_reports_disabled_configuration_without_starting_replay(client):
    purchases = imported(client)
    products = client.get("/api/products").json()
    product_id = next(p["id"] for p in products if p["purchase_id"] == purchases[0])
    response = client.post("/api/collaborations", json={"product_ids": [product_id],
        "mode": "live", "idempotency_key": "disabled-team"})
    assert response.status_code == 503
