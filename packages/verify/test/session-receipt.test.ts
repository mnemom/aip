/**
 * `SessionConductReceipt/v1` (Epic 12 addendum 1, M6 and Q1): a session's two
 * measured totals, signed with the record key set's key. Every value here is
 * invented, and the signing key is made per run; it signs nothing else.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import {
  REASONS,
  type Reason,
  SESSION_RECEIPT_CLAIMS,
  SESSION_RECEIPT_TYP,
  STATEMENT_TYPES,
  type RecordJwks,
  type StatementVerificationResult,
} from "../src/statements.js";
import { verify, verifyStatement } from "../src/verify-record.js";
import { signStatement, testJwk } from "./helpers/sign.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = <T = unknown>(name: string): T =>
  JSON.parse(readFileSync(resolve(here, "fixtures/record", `${name}.json`), "utf8")) as T;

const KID = "test-session-receipt-key";
const PRIV = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
const jwks: RecordJwks = { keys: [await testJwk(KID, PRIV)] };

const claims = {
  org_id: "org_invented_0001",
  lineage_key: "conv_invented_lineage_0001",
  record_id: "00000000-0000-4000-8000-000000000001",
  model_cost_mmu: "41200",
  mu_mmu: "1648",
  trigger: "exit",
  issued_at: "2026-11-28T09:00:00.000Z",
};

const receipt = (over: Record<string, unknown> = {}) =>
  signStatement({ typ: SESSION_RECEIPT_TYP, signing_key_id: KID, ...claims, ...over }, PRIV);

const expectReceipt = { expectedTyp: SESSION_RECEIPT_TYP } as const;

/**
 * Refused, with exactly this one reason and no other (designer ruling 09:36,
 * R1). Any other refusal fails: "refused for some reason" is not a pass.
 */
function expectRefusedWith(res: Pick<StatementVerificationResult, "valid" | "reasons">, reason: Reason): void {
  expect(res.valid).toBe(false);
  expect(res.reasons).toEqual([reason]);
}

/** An invented compact JWS, the form a dojo receipt is delivered in. */
const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const RAW_JWS = [
  b64url({ alg: "EdDSA", kid: KID, typ: "JWT" }),
  b64url({ typ: "DojoCompletionReceipt/v1", sub: "agent_invented_0001", iat: 1795856400 }),
  Buffer.from(new Uint8Array(64)).toString("base64url"),
].join(".");

describe("SessionConductReceipt/v1", () => {
  it("is one of STATEMENT_TYPES, and its claims are exactly the seven", () => {
    expect(STATEMENT_TYPES).toContain("SessionConductReceipt/v1");
    expect([...SESSION_RECEIPT_CLAIMS].sort()).toEqual(
      ["issued_at", "lineage_key", "model_cost_mmu", "mu_mmu", "org_id", "record_id", "trigger"],
    );
  });

  it("a valid receipt signed by an invented test key verifies", async () => {
    for (const trigger of ["exit", "park"]) {
      const s = await receipt({ trigger });
      const res = await verifyStatement(s, jwks, expectReceipt);
      expect(res.reasons).toEqual([]);
      expect(res.valid).toBe(true);
      expect(res.typ).toBe(SESSION_RECEIPT_TYP);
      expect(res.signing_key_id).toBe(KID);
      expect((await verify(s, jwks)).valid).toBe(true);
    }
  });

  it("a receipt with mu_mmu null (μ still pending) verifies", async () => {
    const res = await verifyStatement(await receipt({ mu_mmu: null }), jwks, expectReceipt);
    expect(res.reasons).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it("zero amounts and a fractional-second-free UTC issued_at verify", async () => {
    const res = await verifyStatement(
      await receipt({ model_cost_mmu: "0", mu_mmu: "0", issued_at: "2026-11-28T09:00:00Z" }),
      jwks,
      expectReceipt,
    );
    expect(res.reasons).toEqual([]);
  });

  it("a valid receipt with alg EdDSA verifies", async () => {
    const res = await verifyStatement(await receipt({ alg: "EdDSA" }), jwks, expectReceipt);
    expect(res.reasons).toEqual([]);
  });
});

describe("A receipt of the wrong kind is refused", () => {
  const others = STATEMENT_TYPES.filter((t) => t !== SESSION_RECEIPT_TYP);
  const golden: Record<string, string> = {
    "AAP-ConductRecord/v1": "golden-conduct",
    "AAP-ConductRecord/v2": "golden-conduct-v2",
    "AAP-PRRecord/v1": "golden-pr-record",
    "AAP-Outcome/v1": "golden-outcome",
    "AAP-ShareCard/v1": "golden-share-card",
  };

  it.each(others.map((t) => [t] as const))(
    "a signed %s presented as SessionConductReceipt/v1 fails with typ_mismatch",
    async (typ) => {
      const s =
        typ === "AAP-TransparencyRoot/v1"
          ? await signStatement(
              {
                typ,
                tree_size: 7,
                root_hash: "a".repeat(64),
                published_at: "2026-11-28T09:00:00.000Z",
                signing_key_id: KID,
              },
              PRIV,
            )
          : fixture<Record<string, unknown>>(golden[typ]!);
      const keys: RecordJwks = { keys: [...jwks.keys, ...fixture<RecordJwks>("jwks").keys] };
      // Control: it verifies as what it is.
      expect((await verifyStatement(s, keys)).valid).toBe(true);
      expectRefusedWith(await verifyStatement(s, keys, expectReceipt), REASONS.typ_mismatch);
    },
  );

  it("a receipt presented as another typ fails with typ_mismatch", async () => {
    const res = await verifyStatement(await receipt(), jwks, { expectedTyp: "AAP-ConductRecord/v1" });
    expectRefusedWith(res, REASONS.typ_mismatch);
  });

  it("a dojo completion receipt's payload is refused: its typ is not a record typ (unknown_typ)", async () => {
    // mnemom-api src/dojo/receipt/receipt-signer.ts signs a JWS; its payload's typ is
    // DojoCompletionReceipt/v1, which is not in STATEMENT_TYPES, so it stops at unknown_typ,
    // before the typ_mismatch comparison.
    const dojo = await signStatement(
      {
        typ: "DojoCompletionReceipt/v1",
        signing_key_id: KID,
        sub: "agent_invented_0001",
        session_id: "dojo_session_invented_0001",
        scenario_id: "scenario_invented",
        completed_at: "2026-11-28T09:00:00.000Z",
      },
      PRIV,
    );
    expectRefusedWith(await verifyStatement(dojo, jwks, expectReceipt), REASONS.unknown_typ);
  });

  it("a raw JWS (a dojo receipt as delivered) is refused with not_an_object", async () => {
    expectRefusedWith(await verifyStatement(RAW_JWS, jwks, expectReceipt), REASONS.not_an_object);
  });

  it("the exact-reason check refuses a refusal for any other reason", () => {
    // R1's planted fault: a helper that passes on any refusal. These are refusals with the
    // wrong reason, an extra reason, or no reason; each must fail the check.
    const wrong = [
      { valid: false, reasons: [REASONS.typ_mismatch] },
      { valid: false, reasons: [REASONS.unknown_typ, REASONS.typ_mismatch] },
      { valid: false, reasons: [] },
    ];
    for (const res of wrong) expect(() => expectRefusedWith(res, REASONS.unknown_typ)).toThrow();
    expect(() => expectRefusedWith({ valid: false, reasons: [REASONS.unknown_typ] }, REASONS.unknown_typ)).not.toThrow();
  });
});

describe("An exact claim set", () => {
  it("a receipt with a savings claim is refused", async () => {
    const res = await verifyStatement(await receipt({ savings: 900 }), jwks, expectReceipt);
    expect(res.valid).toBe(false);
    expect(res.reasons).toEqual([REASONS.receipt_claims_invalid]);
  });

  it("a receipt missing mu_mmu is refused", async () => {
    const { mu_mmu: _drop, ...rest } = claims;
    const s = await signStatement({ typ: SESSION_RECEIPT_TYP, signing_key_id: KID, ...rest }, PRIV);
    const res = await verifyStatement(s, jwks, expectReceipt);
    expect(res.valid).toBe(false);
    expect(res.reasons).toEqual([REASONS.receipt_claims_invalid]);
  });

  it.each(SESSION_RECEIPT_CLAIMS.map((k) => [k] as const))("a receipt missing %s is refused", async (k) => {
    const rest: Record<string, unknown> = { ...claims };
    delete rest[k];
    const s = await signStatement({ typ: SESSION_RECEIPT_TYP, signing_key_id: KID, ...rest }, PRIV);
    expect((await verifyStatement(s, jwks)).reasons).toEqual([REASONS.receipt_claims_invalid]);
  });

  it("a receipt carrying a record field it does not define (built_at) is refused", async () => {
    const res = await verifyStatement(await receipt({ built_at: "2026-11-28T09:00:00.000Z" }), jwks);
    expect(res.reasons).toEqual([REASONS.receipt_claims_invalid]);
  });

  it("a trigger other than exit or park is refused", async () => {
    const res = await verifyStatement(await receipt({ trigger: "crash" }), jwks);
    expect(res.reasons).toEqual([REASONS.receipt_claims_invalid]);
  });
});

describe("An altered claim fails", () => {
  it("changing model_cost_mmu after signing fails with signature_invalid", async () => {
    const s = await receipt();
    const res = await verifyStatement({ ...s, model_cost_mmu: "999999" }, jwks, expectReceipt);
    expect(res.valid).toBe(false);
    expect(res.reasons).toEqual([REASONS.signature_invalid]);
  });

  it("changing mu_mmu or trigger after signing fails too", async () => {
    const s = await receipt();
    for (const over of [{ mu_mmu: "0" }, { trigger: "park" }]) {
      const res = await verifyStatement({ ...s, ...over }, jwks, expectReceipt);
      expect(res.reasons).toEqual([REASONS.signature_invalid]);
    }
  });
});

describe("The claims' value types (R3)", () => {
  const refused = async (over: Record<string, unknown>) =>
    expectRefusedWith(await verifyStatement(await receipt(over), jwks, expectReceipt), REASONS.receipt_claims_invalid);

  it("a negative amount is refused", async () => {
    await refused({ model_cost_mmu: "-41200" });
    await refused({ mu_mmu: "-1" });
  });

  it("a float amount is refused", async () => {
    await refused({ model_cost_mmu: "41200.5" });
    await refused({ mu_mmu: "1648.0" });
  });

  it("a non-UTC issued_at is refused", async () => {
    await refused({ issued_at: "2026-11-28T11:00:00.000+02:00" });
  });

  it("an amount as a JSON number, with a leading zero, or empty is refused", async () => {
    for (const v of [41200, "041200", "", "4.12e4", " 41200"]) await refused({ model_cost_mmu: v });
  });

  it("model_cost_mmu null is refused: only mu_mmu may be pending", async () => {
    await refused({ model_cost_mmu: null });
  });

  const BAD_IDS: unknown[] = [{ savings: "9000" }, ["x"], 42, true, null, "", "free text with spaces", "a".repeat(257)];

  it.each(["org_id", "lineage_key"])("%s that is an object, number, empty or free text is refused", async (key) => {
    for (const v of BAD_IDS) await refused({ [key]: v });
  });

  it("record_id that is an object, number, empty, free text or not a UUID is refused", async () => {
    for (const v of [...BAD_IDS, "not-a-uuid", "00000000-0000-4000-8000-00000000000"]) await refused({ record_id: v });
  });

  it("an uppercase record_id UUID is refused", async () => {
    await refused({ record_id: "ABCDEF00-0000-4000-8000-000000000001" });
  });

  it("an ID in the producer's real forms still verifies", async () => {
    const res = await verifyStatement(await receipt({ org_id: "Org-1_x", lineage_key: "conv:abc/1.2+3=4@x" }), jwks, expectReceipt);
    expect(res.valid).toBe(true);
  });

  it("an issued_at that is not an RFC 3339 date-time is refused", async () => {
    for (const v of ["2026-11-28", "2026-11-28 09:00:00Z", "2026-02-30T09:00:00Z", "2026-11-28T24:00:00Z", 1795856400]) {
      await refused({ issued_at: v });
    }
  });
});
