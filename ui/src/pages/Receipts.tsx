import { useState } from "react";
import { api, type Receipt } from "../lib/api";
import { useApi } from "../lib/useApi";
import { Panel, SectionTitle, Empty, ErrorNote } from "../components/shell";
import { signedBps, apy, costUsd, pct, shortHash, timeAgo } from "../lib/format";

function AllocationBar({ allocation }: { allocation: Record<string, number> }) {
  const entries = Object.entries(allocation).filter(([, v]) => v > 0);
  if (entries.length === 0) return <span className="text-xs text-muted">all cash</span>;

  return (
    <div className="space-y-1">
      <div className="flex h-2 overflow-hidden border border-edge bg-paper">
        {entries.map(([vaultId, fraction], i) => (
          <div
            key={vaultId}
            title={`${vaultId} ${pct(fraction)}`}
            style={{
              width: `${fraction * 100}%`,
              // Stepped opacity keeps segments distinguishable without
              // introducing a second hue that would compete with the accent.
              opacity: 1 - i * 0.18,
            }}
            className="bg-accent"
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 text-[11px] text-muted">
        {entries.map(([vaultId, fraction]) => (
          <span key={vaultId}>
            {vaultId} <span className="tabular text-ink">{pct(fraction, 0)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function ReceiptCard({ receipt }: { receipt: Receipt }) {
  const [open, setOpen] = useState(false);

  return (
    <Panel className="p-4">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="text-sm font-medium text-ink">epoch {receipt.epoch}</span>
        <span className="text-xs text-muted">{receipt.model}</span>
        <span
          className={`tabular text-sm font-medium ${
            receipt.yield_delta_bps > 0
              ? "text-good"
              : receipt.yield_delta_bps < 0
                ? "text-bad"
                : "text-muted"
          }`}
          title="How much this decision improved on the allocation it inherited. Zero means the arm held its position — see the tournament for what that position was earning."
        >
          {signedBps(receipt.yield_delta_bps, 2)}
        </span>
        {!receipt.policy_checks_passed ? (
          <span className="chip chip-warn">guards held allocation</span>
        ) : null}
        <span className="ml-auto text-xs text-muted">{timeAgo(receipt.timestamp)}</span>
      </div>

      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-muted">
            before
          </div>
          <AllocationBar allocation={receipt.pre_allocation} />
        </div>
        <div>
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-muted">
            after
          </div>
          <AllocationBar allocation={receipt.post_allocation} />
        </div>
      </div>

      <p className="mt-3 text-sm leading-7 text-muted">{receipt.rationale}</p>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <span>
          confidence <span className="tabular text-ink">{pct(receipt.confidence, 0)}</span>
        </span>
        <span>
          risk <span className="tabular text-ink">{pct(receipt.risk_score, 0)}</span>
        </span>
        <span>
          cost <span className="tabular text-ink">{costUsd(receipt.reasoning_cost_usd)}</span>
        </span>
        <span>
          settlement <span className="text-ink">{receipt.settlement_mode}</span>
        </span>
        <button
          onClick={() => setOpen((v) => !v)}
          className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
        >
          {open ? "hide proof" : "show proof"}
        </button>
      </div>

      {open ? (
        <div className="mt-3 space-y-2 border-t border-rule pt-3 text-xs">
          <div>
            <span className="text-muted">receipt hash </span>
            <span className="tabular break-all font-mono text-ink">{receipt.receipt_hash}</span>
          </div>
          {receipt.anchor ? (
            <>
              <div>
                <span className="text-muted">anchored in ledger </span>
                <span className="tabular text-ink">{receipt.anchor.ledger}</span>
                <span className="text-muted"> on Stellar </span>
                <span className="tabular text-ink">{receipt.anchor.network}</span>
              </div>
              <a
                href={receipt.anchor.explorer_url}
                target="_blank"
                rel="noreferrer noopener"
                className="btn btn-primary mt-1"
              >
                verify on Stellar Expert: {shortHash(receipt.anchor.tx_hash, 14)} ↗
              </a>
              <p className="mt-2 text-muted">
                The transaction&apos;s native 32-byte MEMO_HASH is this receipt hash, so the decision
                provably existed at that ledger&apos;s close time.
              </p>
            </>
          ) : (
            <p className="text-warn">
              Not anchored on Stellar. Set STELLAR_ANCHOR_SECRET and fund the account to publish hashes.
            </p>
          )}
          {receipt.policy_violations.length > 0 ? (
            <div>
              <span className="text-muted">violations: </span>
              <span className="text-warn">{receipt.policy_violations.join("; ")}</span>
            </div>
          ) : null}
          <div className="text-muted">
            observed yields:{" "}
            {Object.entries(receipt.observed_yields_bps)
              .map(([v, b]) => `${v} ${apy(b)}`)
              .join(" · ")}
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

export function Receipts() {
  const { data, error } = useApi(() => api.receipts(), 30_000);
  const [arm, setArm] = useState<string>("all");

  if (error && !data) return <ErrorNote error={error} />;
  if (!data) return <Empty>Loading receipts…</Empty>;

  const arms = Object.keys(data);
  const all = Object.values(data)
    .flat()
    .sort((a, b) => b.epoch - a.epoch || a.model.localeCompare(b.model));
  const shown = arm === "all" ? all : (data[arm] ?? []).slice().sort((a, b) => b.epoch - a.epoch);

  if (all.length === 0) {
    return (
      <Empty>
        No receipts yet. Run <span className="text-ink">pnpm epoch</span> to produce the first one.
      </Empty>
    );
  }

  const anchored = all.filter((r) => r.anchor).length;

  return (
    <div>
      <SectionTitle hint={`${anchored} of ${all.length} anchored onchain`}>
        Receipt log
      </SectionTitle>

      <div className="mb-4 flex flex-wrap gap-2">
        {["all", ...arms].map((id) => (
          <button
            key={id}
            onClick={() => setArm(id)}
            className={`pill ${arm === id ? "is-active" : ""}`}
          >
            {id}
          </button>
        ))}
      </div>

      <div className="space-y-3">
        {shown.map((receipt) => (
          <ReceiptCard key={`${receipt.model}-${receipt.epoch}`} receipt={receipt} />
        ))}
      </div>

      <p className="mt-6 text-xs text-muted">
        Every receipt above can be re-verified offline and against the chain with{" "}
        <span className="text-ink">python3 scripts/verify.py --all --rpc</span>.
      </p>
    </div>
  );
}
