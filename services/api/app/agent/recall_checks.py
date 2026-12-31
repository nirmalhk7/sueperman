"""Snapshot purchase facts once and journal each finished lookup with its audit event."""

from sqlalchemy import select

from app.models import AgentRun, AuditEvent
from app.schemas import PurchaseRecallCheck, RecallComparison


def _snapshot(entity, enabled):
    facts = entity.payload["product"]
    return PurchaseRecallCheck(
        product_id=entity.id,
        product_name=facts["product_name"],
        model_number=facts.get("model_number"),
        purchased_at=facts.get("date_purchased"),
        merchant=facts.get("merchant"),
        order_reference_redacted=facts.get("order_reference_redacted"),
        search_term=facts.get("brand") or facts["product_name"],
        status="not_completed" if enabled else "source_unavailable",
    ).model_dump(mode="json")


class RecallProgress:
    def __init__(self, run, products, enabled):
        self.tracked = run.payload["mode"] == "live" and not run.payload.get("allow_recorded_fallback", True)
        self.checks = {p.id: _snapshot(p, enabled) for p in products} if self.tracked else {}
        self.save(run)

    def save(self, run):
        if self.tracked:
            # Replace individual entries as lookups finish so the initial snapshot stays immutable.
            run.payload = run.payload | {"recall_checks": list(self.checks.values())}

    def unavailable(self, product_id):
        if self.tracked:
            self.checks[product_id] = self.checks[product_id] | {"status": "source_unavailable"}

    def complete(self, product_id, truncated, comparisons):
        if not self.tracked:
            return None
        checkpoint = {
            "product_id": product_id,
            "status": "limited" if truncated else "compared",
            "comparisons": comparisons,
        }
        self.checks[product_id] = self.checks[product_id] | checkpoint
        return checkpoint

    def record(self, opportunity, notice, comparisons, truncated, last):
        if not self.tracked:
            return None
        comparisons.append(RecallComparison(
            opportunity_id=opportunity.id, notice=notice, status=opportunity.payload["status"],
        ).model_dump(mode="json"))
        if last:
            return self.complete(opportunity.product_id, truncated, comparisons)
        return None

    def has_results(self):
        return any(check["status"] in {"compared", "limited"} for check in self.checks.values())


def restore_checks(session, run, payload):
    checks = payload.get("recall_checks")
    if not isinstance(run, AgentRun) or not checks:
        return
    checkpoint = AuditEvent.payload["recall_check_checkpoint"]
    completed = {
        item["product_id"]: item
        for item in session.scalars(
            select(checkpoint)
            .where(AuditEvent.run_id == run.id, checkpoint["product_id"].as_string().is_not(None))
            .order_by(AuditEvent.seq)
        )
    }
    payload["recall_checks"] = [check | completed.get(check["product_id"], {}) for check in checks]
