# Contributing to Vault-Pilot

Thanks for your interest in contributing to **Vault-Pilot** — the autonomous RWA treasury agent on Stellar with deterministic guardrails, `MEMO_HASH` receipt anchoring, and Soroban `TreasuryVault` enforcement.

---

## Drips Stellar Wave Contributions

Vault-Pilot participates in **Drips Stellar Wave**. To contribute and earn Wave points cleanly:

1. **Browse Open Wave Issues:** Check GitHub Issues labeled `stellar-wave` or review the full roadmap in [docs/WAVE_ISSUES.md](docs/WAVE_ISSUES.md). Issues are tiered by complexity:
   - `trivial` (**100 pts**) — starter tasks, unit tests, CLI flags, and UI polish (`good first issue`)
   - `medium` (**150 pts**) — Soroban contract extensions, anchoring resilience, and API/UI integrations
   - `high` (**200 pts**) — Soroban yield telemetry adapters, Freighter wallet signing, and risk-adjusted benchmarking
2. **Apply Before Coding:** Comment on the GitHub issue (or apply via the Drips Wave portal) with a brief 2–3 sentence plan and wait to be assigned before starting work.
3. **One Issue Per PR:** Keep each pull request scoped to a single assigned issue and include `Closes #<issue-number>` in the PR description.

---

## Development Workflow

1. Fork the repository and create a branch from `main`:
   ```bash
   git checkout -b feat/issue-<number>-short-description
   # or fix/issue-<number>-short-description, docs/issue-<number>-short-description
   ```
2. Install workspace dependencies (root + `ui/`):
   ```bash
   pnpm install
   ```
3. Implement your changes and add/update tests covering every acceptance criterion in the issue.
4. Run all local validation commands below and verify they pass.
5. Open a pull request referencing the issue (`Closes #<issue>`), summarizing what changed and how you verified it.

---

## Local Validation Commands

Every pull request must pass the Soroban Rust checks, TypeScript/Vitest checks, and UI build locally:

```bash
# 1. Soroban smart contract unit tests
cargo test --manifest-path stellar/Cargo.toml
# (or: pnpm test:stellar)

# 2. Soroban WASM contract build
cd stellar && stellar contract build && cd ..
# (or: pnpm build:stellar)

# 3. TypeScript typecheck, unit tests, and full backend + UI build
pnpm typecheck
pnpm test
pnpm build:all

# 4. (If modifying scripts/verify.py or receipts) Verify receipt integrity
python3 scripts/verify.py --all
```

---

## Pull Request Checklist

- [ ] Assigned issue referenced with `Closes #<issue-number>`
- [ ] `cargo test --manifest-path stellar/Cargo.toml` passes
- [ ] `cd stellar && stellar contract build` succeeds
- [ ] `pnpm typecheck`, `pnpm test`, and `pnpm build:all` pass
- [ ] Tests added or updated for all new or changed behavior
- [ ] Documentation (`README.md`, `policy.yaml` comments) updated if behavior changed
- [ ] No secrets, Stellar `S...` secret keys, or `.env` files committed

---

## Security

Please do not report vulnerabilities in public issues — see [SECURITY.md](SECURITY.md).

## Code of Conduct

Participation in this project is covered by the [Code of Conduct](CODE_OF_CONDUCT.md). Be kind and assume good faith.

## License

By contributing, you agree that your contributions are licensed under the project's MIT license (see [LICENSE](LICENSE)).
