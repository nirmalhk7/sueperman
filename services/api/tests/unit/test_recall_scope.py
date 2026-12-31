from datetime import UTC, datetime

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from app.main import create_app
from app.matching.recall import match_recall
from app.providers.cpsc import CPSCRecallSource
from app.schemas import Condition, ProductInput, RecallRecord

# Synthetic payloads use the legacy adapter's recognized identity and canonical
# wording so they exercise its trusted path. The URLs, changes and purchases are fictional.
TITLE = "NEWDERY Power Banks Recalled Due to Fire and Burn Hazards; Risk of Serious Injury; Sold on Amazon"
DESCRIPTION = (
    "This recall involves NEWDERY power banks with model number ZHX-PB22. "
    "The power banks are black with yellow cables. The brand name “NEWDERY” is engraved on "
    "the front and the model number “ZHX-PB22” is printed on the back."
)


def synthetic_row(title, description):
    return {
        "RecallID": 999999,
        "RecallNumber": "26792",
        "URL": "https://www.cpsc.gov/Recalls/2026/Fictional-Scope-Regression",
        "Description": description,
        "Title": title,
    }


@pytest.mark.parametrize(("title", "description", "model", "expected"), [
    (TITLE, DESCRIPTION + " Coverage has expanded to ZHX-PB23.", "ZHX-PB23", "needs_review"),
    (TITLE + " Only lot A1, UPC 123456789012.", DESCRIPTION, "ZHX-PB22", "needs_review"),
    (TITLE, DESCRIPTION + " Only lot A1, UPC 123456789012.", "ZHX-PB22", "needs_review"),
    (TITLE + " Only serial prefixes AA or BB.", DESCRIPTION, "ZHX-PB22", "needs_review"),
    (TITLE + " Only serial prefixes BB or AA.", DESCRIPTION, "ZHX-PB22", "needs_review"),
    (TITLE, DESCRIPTION, "ZHX-PB22", "verified_match"),
    (TITLE, DESCRIPTION, "ZHX-PB23", "rejected"),
])
@pytest.mark.asyncio
async def test_provider_requires_reviewed_scope(tmp_path, title, description, model, expected):
    row = synthetic_row(title, description)
    product = ProductInput(product_name="Portable power bank", brand="NEWDERY",
                           model_number=model, serial_prefix="BB", upc="999999999999", batch="B2")
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json=[row]))
    async with httpx.AsyncClient(transport=transport) as client:
        record, = await CPSCRecallSource(client=client, cache_dir=tmp_path).search(product)
    assert match_recall(product, record).status == expected


@pytest.fixture
def reviewed_record():
    return RecallRecord(reference="99-001", title="Fictional notice", brand="ExampleTech",
                        family="power bank", models=["EX-01"], fetched_at=datetime.now(UTC),
                        official_url="https://www.cpsc.gov/Recalls/2026/Fictional-EX-01",
                        source_type="government", publisher="Fixture", excerpt="ExampleTech power bank EX-01")


@pytest.mark.parametrize("prefixes", [["AA", "BB"], ["BB", "AA"]])
def test_structured_serial_alternatives_are_order_independent(reviewed_record, prefixes):
    reviewed_record.conditions = [Condition(name="serial_prefix", expected=prefixes)]
    product = ProductInput(product_name="ExampleTech Power Bank", brand="ExampleTech", model_number="EX-01")
    for observed, expected in [("BB", "verified_match"), ("ZZ", "rejected"), (None, "needs_review")]:
        product.serial_prefix = observed
        assert match_recall(product, reviewed_record).status == expected


def test_accessory_excluding_the_device_is_not_verified(reviewed_record):
    product = ProductInput(product_name="Protective sleeve excluding the power bank", brand="ExampleTech",
                           model_number="EX-01")
    assert match_recall(product, reviewed_record).status == "needs_review"


def test_title_change_revokes_existing_remedy_approval(tmp_path, monkeypatch):
    monkeypatch.setenv("CPSC_LIVE_ENABLED", "true")
    row = synthetic_row(TITLE, DESCRIPTION) | {"RemedyOptions": [{"Option": "Refund"}]}
    csv = (b"order_id,purchased_at,merchant,product_name,brand,model_number,batch,upc\n"
           b"FICTION-01,2025-01-01,Fiction Shop,Portable Power Bank,NEWDERY,ZHX-PB22,B2,999999999999\n")
    with respx.mock as remote, TestClient(create_app(f"sqlite:///{tmp_path}/scope.db")) as client:
        route = remote.get("https://www.saferproducts.gov/RestWebServices/Recall").respond(200, json=[row])
        upload = client.post("/api/uploads/purchases", files={"file": ("fiction.csv", csv, "text/csv")})
        assert upload.status_code == 200

        def run(key):
            started = client.post("/api/runs", json={
                "purchase_ids": upload.json()["purchase_ids"], "mode": "live",
                "allow_recorded_fallback": False, "idempotency_key": key,
            })
            assert started.status_code == 200
            opportunity, = client.get("/api/opportunities", params={"run_id": started.json()["run_id"]}).json()
            return opportunity

        original = run("before")
        assert original["status"] == "verified_match"
        prepare = f"/api/opportunities/{original['id']}/claim-packet"
        packet = client.post(prepare)
        assert packet.status_code == 200
        path = f"/api/claim-packets/{packet.json()['id']}"
        assert client.post(path + "/approve-local", json={"confirmed": True}).status_code == 200
        assert client.post(path + "/export").status_code == 200

        route.respond(200, json=[row | {"Title": TITLE + " Only lot A1, UPC 123456789012."}])
        changed = run("after")
        assert changed["id"] == original["id"]
        assert changed["status"] == "needs_review"
        assert client.post(prepare).status_code == 409
        assert client.post(path + "/approve-local", json={"confirmed": True}).status_code == 409
        assert client.post(path + "/export").status_code == 409
