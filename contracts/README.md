# Trident reference contracts

A minimal SEP-41 fungible token contract (`contracts/token`) used to give
Trident's tests, deploy scripts, and E2E suite a deterministic on-chain
contract to exercise. Its storage layout (`Balance(Address)`) matches what
the indexer's storage-snapshot fetcher (issue #270) expects.

This directory is its own Cargo workspace, separate from the root workspace:
Soroban contracts build for `wasm32` with `#![no_std]` and their own release
profile, which doesn't belong alongside the indexer/API services.

## Prerequisites

- [stellar CLI](https://developers.stellar.org/docs/tools/developer-tools/cli/stellar-cli)
  **v30.0.0 or newer** (`stellar --version`). The contracts use soroban-sdk 30,
  which refuses a WASM build driven by an older CLI or by plain `cargo build`;
  build with `stellar contract build` (what `./scripts/build.sh` runs).
- Rust with a wasm target the installed CLI/toolchain supports
  (`wasm32-unknown-unknown` or `wasm32v1-none` — `stellar contract build`
  picks the right one automatically)
- Docker, for the local network

## Build

```bash
./scripts/build.sh
```

Produces `contracts/target/<wasm-target>/release/trident_reference_token.wasm`.

## Deploy + invoke — local

Start a local Stellar quickstart network (Horizon + Soroban RPC + friendbot
on `localhost:8000`):

```bash
stellar container start local
```

Deploy and initialize the reference token:

```bash
./scripts/deploy_local.sh
```

Run the deterministic invocation sequence (mint → transfer → approve →
transfer_from → burn) against it:

```bash
./scripts/invoke.sh local
```

Point the indexer at the local network by setting `STELLAR_RPC_URL` (or
`STELLAR_RPC_URLS`) to `http://localhost:8000/rpc` and adding the printed
contract id to `indexed_contracts`.

## Deploy + invoke — testnet

```bash
./scripts/deploy_testnet.sh   # funds the deploying account via friendbot
./scripts/invoke.sh testnet
```

## Deterministic event sequence

`invoke.sh` always emits, in order: `mint`, `transfer`, `approve`,
`transfer` (from the `transfer_from` call), `burn` — the fixed sequence the
E2E suite (issue #268) asserts against.

## `shapes`: a reference contract for every decoder-supported `ScVal` shape

`token`/`counter`/`nft`/`escrow` only emit the event shapes their own
standards actually use (symbols, addresses, `i128` amounts, small maps).
`crates/common/src/scval.rs` decodes far more than that — `U256`/`I256`,
`Bytes`/`BytesN`, nested `Vec`/`Map`, non-symbol map keys, `Timepoint`/
`Duration`, muxed addresses, and events carrying the protocol max of four
topics — and none of those reach the E2E suite from a real on-chain
contract, so a regression in one of those decoder arms is only ever caught
by a unit test against hand-built XDR.

`shapes` (crate `trident-reference-shapes`) exists to close that gap: each
function below publishes exactly one event, engineered to force one decoder
arm the other reference contracts never touch.

| Function | Forces the decoder to handle |
|---|---|
| `emit_ints()` | `U32`/`I32`/`U64`/`I64`/`U128`/`I128` at values beyond what a plain `f64`/JS number represents exactly, plus `U256`/`I256`. |
| `emit_bytes()` | Dynamic `Bytes` and fixed-size `BytesN<32>`. |
| `emit_nested()` | A map containing a vec of maps, plus maps keyed by `U32`, `Bytes`, and `Address` (not just `Symbol`). |
| `emit_four_topics()` | The protocol maximum of four topics, each a different type. |
| `emit_many(n)` | `n` distinct events published by a single invocation, to exercise per-transaction event indexing. |
| `emit_time()` | `Timepoint` and `Duration`. |

They use the raw, deprecated `env.events().publish(topics, data)` API rather
than the `#[contractevent]` macro, because several of these shapes — four
topics, non-symbol map keys, nested collections — don't fit that macro's
single-struct-with-named-topic-fields model.

### Adding a new shape

1. Add a function to `contracts/shapes/src/lib.rs` that publishes one event
   forcing the new arm, following the existing functions' pattern (build the
   `Val`/`Vec<Val>` data by hand if the shape doesn't fit `#[contractevent]`).
2. Add a unit test asserting the function publishes the event you expect
   (event *count* is enough — see the test module's own comment for why it
   doesn't try to assert the exact `Val` encoding).
3. If the shape is one the indexer/API needs to prove end-to-end (not just
   unit-tested), wire a deploy+invoke step for it into the
   `e2e-contract-events` job in `.github/workflows/integration.yml`,
   alongside the existing `token` deploy/invoke steps, and assert the API's
   decoded JSON for it.
