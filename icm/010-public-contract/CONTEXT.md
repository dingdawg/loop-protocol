# Stage 010 — public contract

Read `contract.json`, then run `done.sh` and `verify.sh`. The first checks a
fixed schema. The second independently checks the package payload and scans this
public ICM folder for implementation disclosures.

Schedules are stored only. This release requires a manual `execute_loop` call
and records the evaluation; it does not execute the external action described by the loop.
