import sqlite3

from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.agent.states import Stage
from app.main import create_app
from app.models import AuditEvent, Product

CSV = (
    b"order_id,purchased_at,merchant,product_name,brand,model_number\n"
    b"SYNTH-1,2024-06-12,Fixture shop,Fixture power bank,NEWDERY,ZHX-PB22\n"
    b"SYNTH-2,2024-06-12,Fixture shop,Fixture power bank,NEWDERY,ZHX-PB23\n"
)


def upload(client):
    return client.post("/api/uploads/purchases", files={"file": ("fixture.csv", CSV, "text/csv")})


def busy():
    return OperationalError(None, None, sqlite3.OperationalError("database is locked"))


def test_interrupted_csv_import_rolls_back_and_retries(tmp_path):
    products_flushed = 0

    def interrupt(_mapper, _connection, _product):
        nonlocal products_flushed
        products_flushed += 1
        if products_flushed == 2:
            raise busy()

    with TestClient(create_app(f"sqlite:///{tmp_path}/import.db"), raise_server_exceptions=False) as client:
        event.listen(Product, "after_insert", interrupt)
        try:
            assert upload(client).status_code == 500
        finally:
            event.remove(Product, "after_insert", interrupt)
        assert products_flushed == 2
        assert client.get("/api/products").json() == []
        retry = upload(client)
        assert retry.status_code == 200
        assert len(retry.json()["purchase_ids"]) == 2
        assert upload(client).json() == retry.json()
        assert {p["id"] for p in client.get("/api/products").json()} == set(retry.json()["product_ids"])


def test_terminal_event_commit_failure_does_not_publish_completed_run(tmp_path):
    failures = []

    def interrupt(session):
        if not failures and any(isinstance(row, AuditEvent) and row.payload["stage"] == Stage.COMPLETED
                                for row in session.new):
            failures.append(True)
            raise busy()

    with TestClient(create_app(f"sqlite:///{tmp_path}/run.db")) as client:
        imported = upload(client)
        assert imported.status_code == 200
        body = {"purchase_ids": imported.json()["purchase_ids"], "mode": "demo", "idempotency_key": "first"}
        event.listen(Session, "before_commit", interrupt)
        try:
            admitted = client.post("/api/runs", json=body)
        finally:
            event.remove(Session, "before_commit", interrupt)
        assert admitted.status_code == 200
        assert failures == [True]
        path = "/api/runs/" + admitted.json()["run_id"]
        interrupted = client.get(path).json()
        assert interrupted["status"] == "partial"
        assert interrupted["job"]["state"] == "interrupted"
        assert client.post("/api/runs", json=body).json()["run_id"] == interrupted["run_id"]

        retry = client.post("/api/runs", json=body | {"idempotency_key": "retry"})
        assert retry.status_code == 200
        retry_path = "/api/runs/" + retry.json()["run_id"]
        assert client.get(retry_path).json()["status"] == "completed"
        assert client.get(retry_path + "/events").json()[-1]["stage"] == Stage.COMPLETED
