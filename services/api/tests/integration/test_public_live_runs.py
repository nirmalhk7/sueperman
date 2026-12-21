"""Public live investigations must never silently substitute recorded results."""

import pytest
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
