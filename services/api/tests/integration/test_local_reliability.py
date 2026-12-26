from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.fixture
def demo(tmp_path):
    with TestClient(create_app(f"sqlite:///{tmp_path}/test.db")) as c:
        ids = c.post("/api/demo/reset").json()["purchase_ids"]
        yield c, {"purchase_ids": ids, "mode": "demo", "idempotency_key": "fixture"}


def test_duplicate_input(demo):
    c, body = demo
    body["purchase_ids"] *= 2
    r = c.post("/api/runs", json=body)
    if r.status_code == 422:
        return
    run = c.get("/api/runs/" + r.json()["run_id"]).json()
    print(run["status"], run["summary"])
    assert run["status"] == "completed"
    assert run["summary"]["products_scanned"] == 5
    assert run["summary"]["verified_matches"] == 1


def test_concurrent_replay(demo):
    c, body = demo
    gate = Barrier(2)

    def submit(_):
        gate.wait(timeout=4)
        return c.post("/api/runs", json=body)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(submit, range(2)))
    assert [r.status_code for r in results] == [200, 200]
    assert len({r.json()["run_id"] for r in results}) == 1
    run = c.get("/api/runs/" + results[0].json()["run_id"]).json()
    assert run["job"]["attempts"] == 1
    assert run["summary"]["prepared_packets"] == 1
    assert c.post("/api/runs", json=body | {"purchase_ids": body["purchase_ids"][:1]}).status_code == 409


def test_late_approval(demo):
    c, body = demo
    run = c.post("/api/runs", json=body).json()["run_id"]
    opps = c.get("/api/opportunities", params={"run_id": run}).json()
    oid = next(o["id"] for o in opps if o["status"] == "verified_match")
    packet = c.post(f"/api/opportunities/{oid}/claim-packet").json()
    path = "/api/claim-packets/" + packet["id"]
    approve = lambda: c.post(path + "/approve-local", json={"confirmed": True})
    first = approve().json()
    assert c.post(path + "/export").status_code == 200
    assert c.get(path).json()["status"] == "exported"
    duplicate = approve()
    after = c.get(path).json()
    print(duplicate.status_code, after["status"], after["approved_at"] == first["approved_at"])
    assert after["status"] == "exported"
    assert after["approved_at"] == first["approved_at"]
