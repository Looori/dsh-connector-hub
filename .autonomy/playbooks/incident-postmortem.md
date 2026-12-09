# Playbook: Incident Postmortem & Antibody Memory

## Trigger
Triggered when `release.yml` executes an automatic rollback, sets `.autonomy/state.json` to `cooldown`, or opens an `autonomy:incident` Issue.

## Steps
1. Inspect the failed workflow run logs and reproduce the exact failure locally in an isolated temp directory.
2. Identify the root cause — never blindly retry a failed release without fixing the underlying defect.
3. Add a permanent regression or chaos test that fails before the fix and passes after.
4. Append a concise lesson entry (`LES-xxx`) to `.autonomy/ledger.json` so future autonomous cycles inherit the antibody.
5. Reset `.autonomy/state.json` (`status: "active"`, `consecutiveFailures: 0`) inside the verified fix PR and pass both `constitution-check` and `red-team-audit`.
6. Close the `autonomy:incident` Issue with root cause, fix commit, and regression test reference.
