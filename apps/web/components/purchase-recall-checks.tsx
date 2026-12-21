import Link from "next/link";
import type { PurchaseRecallCheck } from "@/lib/api";

function checkLabel(check: PurchaseRecallCheck) {
  switch (check.status) {
    case "not_completed": return "Check did not finish";
    case "source_unavailable": return "CPSC source unavailable";
    case "limited": return "Search limited to the first 10 notices";
    case "compared":
      if (check.comparisons.length === 0) return "Search returned no notices";
      return check.comparisons.length === 1
        ? "1 notice compared" : `${check.comparisons.length} notices compared`;
  }
}

const comparisonLabels: Record<string, string> = {
  verified_match: "Recall matched",
  rejected: "Excluded from this notice",
  needs_review: "Review needed",
};

export function PurchaseRecallChecks({ checks, checkedAt }: { checks: PurchaseRecallCheck[]; checkedAt?: string }) {
  const compared = checks.filter(check => check.status === "compared").length;
  return (
    <section className="section" aria-labelledby="recall-checks">
      <h2 id="recall-checks">Recall check by purchase</h2>
      <div className="panel recall-checks">
        <p><strong>{compared} of {checks.length} purchase lookups completed without truncation.</strong></p>
        <p className="small">
          Models and outcomes are saved from this check{checkedAt && <> on <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString()}</time></>}.
          {" "}Evidence links open the current record. A search with no notices cannot establish that a product is safe.
        </p>
        <ul className="recall-check-list">
          {checks.map(check => (
            <li key={check.product_id} className="recall-check-row">
              <div>
                <h3>{check.product_name}</h3>
                <p className="small">Model used · {check.model_number || "Not supplied"}</p>
                {(check.merchant || check.purchased_at || check.order_reference_redacted) && (
                  <p className="small">{[check.merchant, check.purchased_at, check.order_reference_redacted && `Order ${check.order_reference_redacted}`].filter(Boolean).join(" · ")}</p>
                )}
              </div>
              <div>
                <strong>{checkLabel(check)}</strong>
                {(check.status === "compared" || check.status === "limited") &&
                  <p className="small">CPSC search term · {check.search_term}</p>}
                {check.comparisons.length > 0 && (
                  <ul className="recall-notice-list">
                    {check.comparisons.map(comparison => (
                      <li key={comparison.opportunity_id}>
                        {comparisonLabels[comparison.status] ?? "Review needed"} ·{" "}
                        <Link href={`/opportunities/${comparison.opportunity_id}`} prefetch={false}>
                          Current evidence for {comparison.notice}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
