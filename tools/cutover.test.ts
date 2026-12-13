import { expect, it } from "bun:test";
import { fixture as fresh } from "./cutover.fixture";

function fixture(target = "staging") {
  const f = fresh(target);
  for (const [action, wait] of [["hold", 0], ["prepare", 65], ["certify", 40]] as const) {
    f.advance(wait);
    const result = f.run(action, { WIB: "2026121623" });
    expect(result.code, result.messages).toBe(0);
    expect(result.trace).not.toMatch(/pause true|cf update|restart|push frozen|apply/);
  }
  return f;
}

it("holds uploads with polling active and refuses early closure or uncertified preparation", () => {
  const f = fresh();
  const patch = (value: object) => ({ GUARD: "patch", PATCH: JSON.stringify(value) });
  expect(f.run("switch").code).not.toBe(0);
  expect(f.run("hold", patch({ paymentHeld: false })).trace).not.toContain("push");
  expect(f.run("hold", patch({ heldAt: 1796999999000 })).code).not.toBe(0);
  const hold = f.run("hold", patch({ paymentsClear: false }));
  expect(hold.code, hold.messages).toBe(0);
  expect(hold.trace).toMatch(/push holding.*cutover:hold.*status/s);
  expect(hold.trace).not.toMatch(/pause true|preparing|restart/);
  expect(f.run("hold").code).not.toBe(0);
  f.advance(64);
  expect(f.run("prepare").trace).not.toContain("push");
  f.advance(1);
  for (const fault of [{ paymentsClear: false }, { paymentHeld: false }, { heldAt: 1796999999000 }]) {
    expect(f.run("prepare", patch(fault)).trace).not.toContain("push");
  }
  const prepare = f.run("prepare");
  expect(prepare.code, prepare.messages).toBe(0);
  expect(prepare.trace).toMatch(/push preparing.*cutover:begin.*status/s);
  expect(f.run("switch").code).not.toBe(0);
  f.advance(39);
  expect(f.run("certify").trace).not.toContain("cutover:certify");
  f.advance(1);
  expect(f.run("certify", {}, f.approval("certify").replace(f.proof, f.cycle)).code).not.toBe(0);
  expect(f.run("certify", patch({ paymentsClear: false })).code).not.toBe(0);
  expect(f.run("certify").code).toBe(0);
  expect(f.run("certify").code).not.toBe(0);
  f.put(f.state + "/evidence", "another review");
  expect(f.run("switch").code).not.toBe(0);
});

it("requires one exact ready preparation before pause and again before the frozen push", () => {
  const f = fixture();
  for (const change of [{ mode: "live", drained: false }, { mode: "holding" }, { mode: "other" }, { target: "production" },
    { cycle: "0".repeat(64) }, { revision: "c".repeat(40) }, { evidence: f.cycle }, { evidence: null }, { heldAt: 1796999999000 },
    { closedAt: 1797003900001 }, { paymentsClear: false }, { paymentHeld: false }, { drained: false }, { cronGuard: 1 },
    { cronsPaused: true }, { storageFrozen: true }]) {
    const result = f.run("switch", { GUARD: "patch", PATCH: JSON.stringify(change) });
    expect(result.code).not.toBe(0);
    expect(result.trace).not.toMatch(/pause true|push|restart/);
  }
  for (const FIELD of ["cycle", "paymentHeld", "heldAt", "closedAt", "evidence", "drained", "paymentsClear", "authFrozen"]) {
    expect(f.run("switch", { GUARD: "missing", FIELD }).trace).not.toContain("pause true");
  }
  const interrupted = f.run("switch", { GUARD: "patch", AFTER: "pause true", PATCH: '{"revision":"wrong"}' });
  expect(interrupted.trace).toContain("pause true");
  expect(interrupted.trace).not.toContain("push frozen");
  expect(f.run("rollback", { GUARD: "patch", PATCH: '{"cycle":"wrong"}' }).trace).not.toMatch(/push|restart|pause false/);
  expect(f.run("rollback").code).toBe(0);
}, 15000);

it("aborts interrupted preparation on either side of each write without an import or second mutation", () => {
  for (const [action, failure] of [["hold", "push holding.json"], ["hold", "installed holding"], ["hold", "committed cutover:hold"],
    ["prepare", "push preparing.json"], ["prepare", "installed preparing"], ["prepare", "committed cutover:begin"],
    ["certify", "cutover:certify"], ["certify", "committed cutover:certify"]]) {
    const f = fresh();
    if (action !== "hold") { expect(f.run("hold").code).toBe(0); f.advance(65); }
    if (action === "certify") { expect(f.run("prepare").code).toBe(0); f.advance(40); }
    const stop = f.run(action, { FAIL: failure, CODE: "signal" });
    expect(stop.code).not.toBe(0);
    expect(stop.trace).toContain(failure);
    expect(f.run(action).code).not.toBe(0);
    const back = f.run("rollback");
    expect(back.code, back.messages).toBe(0);
    expect(back.trace).toMatch(/pg fence.*reverse T0.*smoke convex/s);
    expect(back.trace).not.toMatch(/import|pause true|cutover:|push frozen/);
    expect(f.text(f.home + "/mode")).toBe("live");
    expect(f.run("hold").code).not.toBe(0);
  }
}, 20000);

it("rejects changed artifacts, expired grants and an interrupted thaw with the wrong revision", () => {
  const f = fresh();
  for (const mode of ["live", "holding", "preparing", "frozen"]) {
    f.put(`${f.state}/${mode}.json`, "wrong");
    expect(f.run("hold").code).not.toBe(0);
    f.put(`${f.state}/${mode}.json`, mode);
  }
  expect(f.run("hold", { EXPIRE_AFTER: "installed holding" }).trace).not.toContain("cutover:hold");
  expect(f.run("rollback", { EDITS: '{"table":"members"}' }).trace).not.toContain("push live");
  const lost = f.run("rollback", { FAIL: "installed live" });
  expect(lost.code).not.toBe(0);
  expect(lost.trace).toContain("push live");
  expect(f.run("rollback", { GUARD: "patch", PATCH: '{"revision":"wrong"}' }).trace).not.toMatch(/push|restart|smoke/);
  const restored = f.run("rollback");
  expect(restored.code, restored.messages).toBe(0);
  expect(restored.trace).not.toMatch(/reverse|import|push live/);
});

it("stops on expiry after pause, and allows PG pending payments only after verified import", () => {
  const f = fixture();
  const late = f.run("switch", { EXPIRE_AFTER: "pause true" });
  expect(late.trace).toContain("pause true");
  expect(late.trace).not.toContain("push frozen");
  expect(f.run("rollback").code).toBe(0);
  const g = fixture();
  expect(g.run("switch").code).toBe(0);
  const back = g.run("rollback", { AFTER: "import", GUARD: "patch", PATCH: '{"paymentsClear":false}' });
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/import.*export observed.*push live/s);
}, 10000);

it("holds the worker, serves webhooks before delta and fences all writers before reverse", () => {
  const f = fixture();
  const forward = f.run("switch");
  expect(forward.code, forward.messages).toBe(0);
  expect(forward.trace).toMatch(/pause true.*push frozen.*pg drain.*disable --now gdgoc-api-worker.*restart gdgoc-web.*export T1.zip.*apply.*enable --now gdgoc-api-worker.*pg resume.*smoke elysia/s);
  expect(forward.trace).not.toMatch(/cf |disable --now gdgoc-api\.service/);
  expect(f.link()).toBe("builds/elysia");
  expect(f.run("switch").code).not.toBe(0);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/pg pause.*disable --now gdgoc-api.service.*pg drain.*disable --now gdgoc-api-worker.*pg fence.*pg verify.*export TARGET.zip.*reverse T1.zip.*import.*push live.*restart gdgoc-web.*pause false.*smoke convex/s);
  expect(back.trace).not.toContain("cf ");
  expect(f.link()).toBe("builds/convex");
  expect(f.run("rollback").code).not.toBe(0);
});

it("requires a matching plan, manual webhook, target credentials, approval, lock and journal", () => {
  const f = fixture();
  for (const vars of [{ LOCK: "yes" }, { CONVEX_DEPLOY_KEY: "prod:wrong|private-key" },
    { SITE_URL: "https://www.gdgocipb.com" }, { CONVEX_TABLE_NUMBERS: "other" }]) {
    expect(f.run("switch", vars).code).not.toBe(0);
  }
  expect(f.run("switch", {}, f.approval("rollback")).code).not.toBe(0);
  expect(f.run("switch", {}, f.approval("switch").replace("webhook:", "missing:")).code).not.toBe(0);
  expect(fresh().run("rollback").code).not.toBe(0);
  expect(f.run("switch", {}, f.approval("switch").replace(f.proof, f.cycle)).code).not.toBe(0);
  f.put(f.state + "/T0.zip", "wrong");
  expect(f.run("switch").trace).not.toContain("pause true");
});

it("only changes the production tunnel after approval, restoring it after import", () => {
  const f = fixture("production");
  const config = () => JSON.parse(f.text(f.home + "/ingress"));
  const original = config();
  expect(f.run("switch", {}, f.approval("switch").replace("Aldio", "rehearsal")).trace).toBe("");
  const switched = f.run("switch");
  expect(switched.code, switched.messages).toBe(0);
  expect(switched.trace).toMatch(/push frozen.*cf update.*cf get.*restart gdgoc-web.*apply/s);
  expect(config()).toEqual({ ingress: [
    { hostname: "convex.gdgocipb.com", service: "http://localhost:3310" },
    { hostname: "convex-site.gdgocipb.com", service: "http://127.0.0.1:3340" },
    { service: "http_status:404" },
  ] });
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/import.*cf update.*push live/s);
  expect(config()).toEqual(original);
  expect(config().ingress[1].service).toBe("http://localhost:3311");
});

it("refuses a different origin, path or ambiguous production route before freezing", () => {
  const f = fixture("production");
  const site = { hostname: "convex-site.gdgocipb.com", service: "http://localhost:3311" };
  for (const ingress of [
    [{ ...site, service: "http://127.0.0.1:3311" }], [{ ...site, service: "http://127.0.0.1:3340" }],
    [{ ...site, path: "/api" }], [site, site],
  ]) {
    f.put(f.home + "/ingress", JSON.stringify({ ingress }));
    const result = f.run("switch");
    expect(result.code).not.toBe(0);
    expect(result.trace).toContain("cf get");
    expect(result.trace).not.toMatch(/pause true|cf update/);
  }
});

it("stops on pause readback or an incomplete auth barrier before exposure", () => {
  for (const fault of [{ FAIL: "readback" }, { AUTH: "false" }]) {
    const f = fixture();
    const result = f.run("switch", fault);
    expect(result.code).not.toBe(0);
    expect(result.trace).not.toMatch(/restart|export|apply|resume/);
    expect(f.link()).toBe("builds/convex");
    expect(f.run("rollback").trace).toContain("reverse T0.zip");
  }
});

it("aborts without repeating a failed pause or push; never imports over live Convex", () => {
  for (const fail of ["pause true", "push frozen.json"]) {
    const f = fixture();
    expect(f.run("switch", { FAIL: fail }).code).not.toBe(0);
    const blocked = f.run("rollback", { FAIL: fail, EDITS: '{"table":"members"}' });
    expect(blocked.code).not.toBe(0);
    expect(blocked.trace).not.toContain("import");
    const retry = f.run("rollback", { FAIL: fail });
    expect(retry.code, retry.messages).toBe(0);
    expect(retry.trace).not.toMatch(/pause true|push frozen|import/);
  }
});

it("refuses to infer a live backend from a failed or incomplete freeze probe", () => {
  const f = fixture();
  expect(f.run("switch", { AUTH: "false" }).code).not.toBe(0);
  for (const fault of [{ FAIL: "status" }, { GUARD: "rpc" }, { GUARD: "empty" }, { GUARD: "malformed" }, { GUARD: "multiple" },
    { AUTH: "false" }, { GUARD: "patch", PATCH: '{"drained":false}' }, { GUARD: "patch", PATCH: '{"cronsPaused":false}' }]) {
    const back = f.run("rollback", fault);
    expect(back.code).not.toBe(0);
    expect(back.trace).toContain("pg fence");
    expect(back.trace.match(/^status$/gm)).toHaveLength(1);
    expect(back.trace).not.toMatch(/reverse |import|push live|restart|pause false/);
  }
});

it("never thaws, restarts or resumes on an unknown restore state", () => {
  const f = fixture();
  expect(f.run("switch").code).toBe(0);
  const first = f.run("rollback", { GUARD: "rpc", AFTER: "map observed.zip" });
  expect(first.code).not.toBe(0);
  expect(first.trace).not.toMatch(/push live|restart|pause false/);
  // The interrupted import must be verified before retrying restoration.
  const stopped = f.run("rollback", { FAIL: "push live.json" });
  expect(stopped.trace).toContain("push live.json");
  for (const fault of [{ FAIL: "status" }, { GUARD: "malformed" }, ...[
    '{"target":"production"}', '{"revision":"wrong"}', '{"mode":"other"}', '{"cronGuard":null}',
    '{"authFrozen":false}', '{"storageFrozen":false}', '{"legacyFrozen":false}', '{"cronsPaused":"true"}',
  ].map(PATCH => ({ GUARD: "patch", PATCH }))]) {
    const back = f.run("rollback", fault);
    expect(back.code).not.toBe(0);
    expect(back.trace.match(/^status$/gm)).toHaveLength(1);
    expect(back.trace).not.toMatch(/push live|restart|pause false|smoke/);
  }
  const pushed = f.run("rollback", { GUARD: "patch", PATCH: '{"cronsPaused":false}', AFTER: "push live.json" });
  expect(pushed.code).not.toBe(0);
  expect(pushed.trace).toContain("push live.json");
  expect(pushed.trace).not.toMatch(/restart|pause false/);
  const restarted = f.run("rollback", { GUARD: "rpc", AFTER: "restart gdgoc-web.service" });
  expect(restarted.code).not.toBe(0);
  expect(restarted.trace).toContain("restart gdgoc-web.service");
  expect(restarted.trace).not.toMatch(/push live|pause false|smoke/);
  const resumed = f.run("rollback", { GUARD: "malformed", AFTER: "pause false" });
  expect(resumed.code).not.toBe(0);
  expect(resumed.trace).not.toContain("smoke");
  const retry = f.run("rollback");
  expect(retry.code, retry.messages).toBe(0);
  expect(retry.trace).not.toMatch(/push live|pause false/);
});

it("limits production exposure to the two named WIB hours, not future daily openings", () => {
  const f = fixture("production");
  for (const WIB of ["2026121700", "2026121702", "2026121801", "2027010601", "2027010702", "2027010801", "2028010701"]) {
    const blocked = f.run("switch", { WIB });
    expect(blocked.code).not.toBe(0);
    expect(blocked.trace).toBe("");
  }
  expect(f.run("switch", { WIB: "2027010701" }).code).toBe(0);
  expect(f.run("rollback", { WIB: "2027010801" }).code).toBe(0);
  const late = fixture("production").run("switch", { LATE: "yes" });
  expect(late.code).not.toBe(0);
  expect(late.trace).toContain("push frozen");
  expect(late.trace).not.toMatch(/cf update|restart|apply/);
});

it("uses T0 after a failed restart, export, or confirmed forward conflict", () => {
  for (const fail of ["restart gdgoc-web.service", "export T1.zip", "apply"]) {
    const f = fixture();
    const result = f.run("switch", { FAIL: fail, CODE: "2" });
    expect(result.code).not.toBe(0);
    expect(result.trace).not.toContain("pg resume");
    expect(f.link()).toBe("builds/elysia");
    const back = f.run("rollback");
    expect(back.code, back.messages).toBe(0);
    expect(back.trace).toContain("reverse T0.zip");
  }
});

it("fences but refuses an ambiguous delta until the exact snapshot has been reconciled", () => {
  for (const code of ["signal", "1"]) {
    const f = fixture();
    expect(f.run("switch", { FAIL: "apply", CODE: code }).code).not.toBe(0);
    const blocked = f.run("rollback");
    expect(blocked.code).not.toBe(0);
    expect(blocked.trace).toContain("pg fence");
    expect(blocked.trace).not.toMatch(/reverse |import|push live/);
    f.put(f.state + "/reconciled", `${f.hash(f.plan)} T1 ${f.hash(f.state + "/T1.zip")}`);
    const retry = f.run("rollback");
    expect(retry.code, retry.messages).toBe(0);
    expect(retry.trace).toContain("reverse T1.zip");
  }
});

it("refuses a mismatching post-import export, even after restart", () => {
  const f = fixture();
  expect(f.run("switch").code).toBe(0);
  const damaged = f.run("rollback", { DAMAGE: "yes" });
  expect(damaged.code).not.toBe(0);
  expect(damaged.trace).toMatch(/mirror.*reverse T1.*import.*export observed/s);
  expect(damaged.trace).not.toContain("push live");
  const retry = f.run("rollback");
  expect(retry.code).not.toBe(0);
  expect(retry.trace).not.toMatch(/reverse |import|push live/);
});

it("resolves lost import acknowledgement without a second replacement", () => {
  const f = fixture();
  expect(f.run("switch").code).toBe(0);
  expect(f.run("rollback", { FAIL: "export observed.zip" }).code).not.toBe(0);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).not.toContain("import");
  expect(back.trace).toMatch(/export recovery.*push live/s);
});

it("keeps Convex frozen on drain, reverse and import failures and never reimports after thaw", () => {
  const f = fixture();
  expect(f.run("switch", { FAIL: "smoke elysia" }).code).not.toBe(0);
  for (const fail of ["pg drain", "pg verify", "reverse T1.zip", "import"]) {
    const back = f.run("rollback", { FAIL: fail, CODE: "2" });
    expect(back.code).not.toBe(0);
    expect(back.trace).toContain(fail);
    if (fail !== "import") expect(back.trace).not.toContain("import");
    expect(back.trace).not.toMatch(/push live|pause false/);
  }
  expect(f.run("rollback", { IMPORTS: '[{"state":{"state":"in_progress"}}]' }).trace).not.toContain("export");
  const restart = f.run("rollback", { FAIL: "restart gdgoc-web.service" });
  expect(restart.trace).toMatch(/export TARGET.*reverse T1.*import.*push live/s);
  const retry = f.run("rollback");
  expect(retry.code, retry.messages).toBe(0);
  expect(retry.trace).not.toMatch(/export|reverse |import/);
  expect(retry.trace).toContain("smoke convex");
});
