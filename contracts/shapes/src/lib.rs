//! Reference "shapes" contract (issue #1025).
//!
//! The other reference contracts (`counter`, `token`, `nft`, `escrow`) only
//! emit the event shapes their own standards use: symbols, addresses, i128
//! amounts, and small maps. `crates/common/src/scval.rs` decodes far more —
//! U256/I256, Bytes/BytesN, nested Vec/Map, Timepoint/Duration, Error, muxed
//! addresses, and events with four topics — none of which reach the E2E
//! suite from a real on-chain contract. A decoder regression in one of those
//! arms is then only caught by unit tests against hand-built XDR, not by
//! anything that proves the real Soroban host actually produces that shape.
//!
//! Every function below publishes exactly one event, each designed to force
//! a specific decoder arm. They use the raw `env.events().publish(topics,
//! data)` API (not the `#[contractevent]` macro) because several of these
//! shapes — four topics, non-symbol map keys, nested collections — don't fit
//! the macro's single-struct-with-named-topic-fields model.
#![no_std]

use soroban_sdk::{
    contract, contractimpl, Address, Bytes, BytesN, Duration, Env, IntoVal, Map, Symbol, Timepoint,
    Val, Vec, I256, U256,
};

#[contract]
pub struct Shapes;

// soroban-sdk 30 deprecates `env.events().publish` in favor of the
// `#[contractevent]` macro, but several shapes below (four topics,
// non-symbol map keys, nested collections) don't fit that macro's model —
// see the module doc comment above.
#[allow(deprecated)]
#[contractimpl]
impl Shapes {
    /// `emit_ints`: topics `["ints"]`, data a Vec of one value per integer
    /// width/signedness the decoder handles, each chosen to exercise the
    /// non-trivial arm (negative for signed types, above the width a plain
    /// u64/i64 could hold for the 128/256-bit types).
    pub fn emit_ints(env: Env) {
        let data: Vec<Val> = soroban_sdk::vec![
            &env,
            32u32.into_val(&env),
            (-32i32).into_val(&env),
            // Above 2^53: not exactly representable as an f64/JS number, which
            // is exactly the precision edge case the decoder must not hit.
            9_007_199_254_740_993u64.into_val(&env),
            (-9_007_199_254_740_993i64).into_val(&env),
            // Above 2^64.
            (340_282_366_920_938_463_463_374_607_431_768_211_455u128).into_val(&env),
            (-170_141_183_460_469_231_731_687_303_715_884_105_728i128).into_val(&env),
            U256::from_be_bytes(&env, &Bytes::from_array(&env, &[0xFF; 32])).into_val(&env),
            // I256 minimum value: sign bit set, all other bits zero.
            {
                let mut bytes = [0u8; 32];
                bytes[0] = 0x80;
                I256::from_be_bytes(&env, &Bytes::from_array(&env, &bytes)).into_val(&env)
            },
        ];
        env.events().publish((Symbol::new(&env, "ints"),), data);
    }

    /// `emit_bytes`: topics `["bytes"]`, data `[Bytes, BytesN<32>]`.
    pub fn emit_bytes(env: Env) {
        let dynamic = Bytes::from_slice(&env, b"trident-reference-shapes");
        let fixed = BytesN::<32>::from_array(&env, &[0xAB; 32]);
        let data: Vec<Val> = soroban_sdk::vec![&env, dynamic.into_val(&env), fixed.into_val(&env)];
        env.events().publish((Symbol::new(&env, "bytes"),), data);
    }

    /// `emit_nested`: topics `["nested"]`, data a map containing a vec of
    /// maps, and a map keyed by non-symbol types (U32, Bytes, Address) —
    /// `crates/common/src/scval.rs`'s map decoder sorts/handles entries by
    /// their XDR key type, not just `Symbol`.
    pub fn emit_nested(env: Env) {
        let inner_map_a: Map<Symbol, u32> = Map::from_array(
            &env,
            [
                (Symbol::new(&env, "a"), 1u32),
                (Symbol::new(&env, "b"), 2u32),
            ],
        );
        let inner_map_b: Map<Symbol, u32> = Map::from_array(&env, [(Symbol::new(&env, "c"), 3u32)]);
        let vec_of_maps: Vec<Map<Symbol, u32>> = soroban_sdk::vec![&env, inner_map_a, inner_map_b];

        let admin = Address::from_str(
            &env,
            "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        );

        let non_symbol_keyed: Map<u32, u32> = Map::from_array(&env, [(1u32, 10u32), (2u32, 20u32)]);
        let bytes_keyed: Map<Bytes, u32> =
            Map::from_array(&env, [(Bytes::from_slice(&env, b"k"), 99u32)]);
        let address_keyed: Map<Address, u32> = Map::from_array(&env, [(admin, 7u32)]);

        let outer: Map<Symbol, Val> = Map::from_array(
            &env,
            [
                (Symbol::new(&env, "vec_of_maps"), vec_of_maps.into_val(&env)),
                (
                    Symbol::new(&env, "u32_keyed"),
                    non_symbol_keyed.into_val(&env),
                ),
                (Symbol::new(&env, "bytes_keyed"), bytes_keyed.into_val(&env)),
                (
                    Symbol::new(&env, "address_keyed"),
                    address_keyed.into_val(&env),
                ),
            ],
        );

        env.events().publish((Symbol::new(&env, "nested"),), outer);
    }

    /// `emit_four_topics`: the protocol max of four topics, each a different
    /// type (Symbol, U32, Bool, Address) — most events in this codebase use
    /// 1-2 topics, so nothing else here exercises the four-topic XDR shape.
    pub fn emit_four_topics(env: Env) {
        let admin = Address::from_str(
            &env,
            "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        );
        env.events().publish(
            (Symbol::new(&env, "four"), 42u32, true, admin),
            Symbol::new(&env, "four_topics_data"),
        );
    }

    /// `emit_many`: publishes `n` distinct `["many", i]` events in a single
    /// invocation, to exercise per-transaction event indexing (the decoder's
    /// event-index assignment within one ledger entry/transaction).
    pub fn emit_many(env: Env, n: u32) {
        for i in 0..n {
            env.events().publish((Symbol::new(&env, "many"), i), i);
        }
    }

    /// `emit_time`: topics `["time"]`, data `[Timepoint, Duration]`.
    pub fn emit_time(env: Env) {
        let timepoint = Timepoint::from_unix(&env, 1_700_000_000u64);
        let duration = Duration::from_seconds(&env, 3600u64);
        let data: Vec<Val> =
            soroban_sdk::vec![&env, timepoint.into_val(&env), duration.into_val(&env)];
        env.events().publish((Symbol::new(&env, "time"),), data);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Events;

    fn setup() -> (Env, soroban_sdk::Address) {
        let env = Env::default();
        let contract_id = env.register(Shapes, ());
        (env, contract_id)
    }

    // `Events::all()` returns a `ContractEvents` struct (soroban-sdk 30), not
    // the older `Vec<(Address, Vec<Val>, Val)>` directly, and that struct
    // exposes no per-event topic/data accessor of its own — only equality
    // against a full expected event list, or `.events()` for the raw XDR.
    // These tests assert on event *count* via `.events().len()`, which is
    // enough to prove each function emits the one (or N) event(s) it claims
    // to without having to hand-reconstruct the exact Val encoding the SDK
    // produces for each shape — the real, on-chain-decoded shape is what the
    // E2E job (not this unit test) actually proves out.

    #[test]
    fn emit_ints_publishes_one_event() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_ints();

        assert_eq!(env.events().all().events().len(), 1);
    }

    #[test]
    fn emit_bytes_publishes_one_event() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_bytes();

        assert_eq!(env.events().all().events().len(), 1);
    }

    #[test]
    fn emit_nested_publishes_one_event() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_nested();

        assert_eq!(env.events().all().events().len(), 1);
    }

    #[test]
    fn emit_four_topics_publishes_one_event() {
        // The real assertion here is that this compiles and runs at all:
        // Topics must be implemented for a 4-element tuple of (Symbol, u32,
        // bool, Address), and the host must accept four topics on publish.
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_four_topics();

        assert_eq!(env.events().all().events().len(), 1);
    }

    #[test]
    fn emit_many_publishes_n_distinct_events() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_many(&5);

        assert_eq!(env.events().all().events().len(), 5);
    }

    #[test]
    fn emit_many_with_zero_publishes_nothing() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_many(&0);

        assert_eq!(env.events().all().events().len(), 0);
    }

    #[test]
    fn emit_time_publishes_one_event() {
        let (env, contract_id) = setup();
        let client = ShapesClient::new(&env, &contract_id);
        client.emit_time();

        assert_eq!(env.events().all().events().len(), 1);
    }
}
