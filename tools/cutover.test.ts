import { expect, it } from "bun:test";
import { fixture as fresh } from "./cutover.fixture";

const warmup = 105 * 60;
const busy = { paymentsClear: false, jobsClear: false, workClear: false };
const patch = (value: object, AFTER = "") => ({ GUARD: "patch", PATCH: JSON.stringify(value), AFTER });

// Start independent failure cases at an already reviewed checkpoint.
function fixture(target = "staging", phase: "new" | "armed" | "held" | "prepared" | "certified" = "certified") {
  const f = fresh(target);
  if (phase === "new") return f;
  const armedAt = f.nowMs();
  f.advance(warmup);
  const heldAt = phase === "armed" ? null : f.nowMs();
  const closedAt = phase === "prepared" || phase === "certified" ? heldAt : null;
  const evidence = phase === "certified" ? f.proof : null;
  f.put(f.home + "/receipt", JSON.stringify({ armedAt, heldAt, storageUntil: armedAt, closedAt, evidence }));
  f.put(f.home + "/mode", closedAt ? "preparing" : "holding");
  f.put(f.state + "/journal", `${f.hash(f.plan)} ${phase} T0 ${armedAt} ${heldAt} ${heldAt ? armedAt : null} ${closedAt} ${evidence ?? "-"}`);
  return f;
}

it("arms outside the window without maintenance, then closes, certifies and switches at warm-up with no extra floor", () => {
  const f = fresh("production");
  const outside = { WIB: "2026121520" };
  expect(f.run("switch").code).not.toBe(0);
  expect(f.run("hold").code).not.toBe(0);
  const arm = f.run("arm", { ...outside, ...patch({ paymentHeld: false, paymentsClear: false }) });
  expect(arm.code, arm.messages).toBe(0);
  expect(arm.trace).toMatch(/map T0.*status.*push holding.*status.*cutover:arm.*status/s);
  expect(f.text(f.state + "/journal")).toBe(`${f.hash(f.plan)} armed T0 ${f.nowMs()} null null null -`);
  expect(f.run("arm").code).not.toBe(0);
  f.advance(warmup - 1);
  expect(f.run("hold").trace).not.toContain("cutover:hold");
  f.advance(1);
  expect(f.run("hold", patch({ paymentHeld: false })).trace).not.toContain("cutover:hold");
  const hold = f.run("hold", { ...outside, ...patch(busy) });
  expect(hold.code, hold.messages).toBe(0);
  expect(hold.trace).toMatch(/status.*cutover:hold.*status/s);
  expect(hold.trace).not.toMatch(/push|pause true|restart/);
  expect(f.run("hold").code).not.toBe(0);
  for (const fault of [{ paymentsClear: false }, { paymentHeld: false }, { jobsClear: false }, { workClear: false },
    { heldAt: f.nowMs() + 1 }, { storageUntil: f.nowMs() }]) {
    const stop = f.run("prepare", patch(fault));
    expect(stop.code).not.toBe(0);
    expect(stop.trace).not.toMatch(/cutover:begin|push/);
  }
  const prepare = f.run("prepare", outside);
  expect(prepare.code, prepare.messages).toBe(0);
  expect(prepare.trace).toMatch(/status.*cutover:begin.*status.*push preparing.*status/s);
  expect(f.run("switch").code).not.toBe(0);
  expect(f.run("certify", {}, f.approval("certify").replace(f.proof, f.cycle)).code).not.toBe(0);
  for (const fault of [{ paymentsClear: false }, { paymentHeld: false }, { jobsClear: false }, { workClear: false }]) {
    expect(f.run("certify", patch(fault)).trace).not.toContain("cutover:certify");
  }
  const certify = f.run("certify", outside);
  expect(certify.code, certify.messages).toBe(0);
  for (const result of [arm, hold, prepare, certify]) {
    expect(result.trace).not.toMatch(/pause true|cf update|restart|push frozen|apply/);
  }
  expect(f.run("certify").code).not.toBe(0);
  f.put(f.state + "/evidence", "another review");
  expect(f.run("switch").code).not.toBe(0);
  f.put(f.state + "/evidence", "synthetic review");
  const switched = f.run("switch", { WIB: "2026121522" });
  expect(switched.code, switched.messages).toBe(0);
}, 20000);

it("rejects stale, busy, legacy or malformed live probes before installing holding", () => {
  const f = fresh();
  for (const fault of [{ GUARD: "legacy" }, { GUARD: "duplicate" }, ...[
    { protocol: 1 }, { protocol: "2" }, { extra: null }, { mode: "live" }, { workClear: false },
    { cycle: "0".repeat(64) }, { armedAt: f.nowMs(), storageUntil: f.nowMs() }, { heldAt: f.nowMs() },
    { storageUntil: f.nowMs() }, { cronsPaused: true },
  ].map(value => patch(value))]) {
    const stop = f.run("arm", fault);
    expect(stop.code).not.toBe(0);
    expect(stop.trace).toContain("status");
    expect(stop.trace).not.toMatch(/push|cutover:arm/);
  }
  const old = f.run("arm", patch({ mode: "holding" }, "installed holding"));
  expect(old.trace).toContain("installed holding");
  expect(old.trace).not.toContain("cutover:arm");
}, 10000);

it("waits through fractional warm-up and the last grant sealed during hold, sampling the clock after status", () => {
  const grant = 65 * 60;
  const f = fresh();
  expect(f.run("arm", { MS: "999" }).code).toBe(0);
  f.advance(warmup);
  expect(f.run("hold").trace).not.toContain("cutover:hold");
  f.advance(1);
  const until = f.nowMs() + grant * 1000;
  for (const storageUntil of [null, f.nowMs() - warmup * 1000 - 2, until + 1000]) {
    expect(f.run("hold", patch({ storageUntil })).trace).not.toContain("cutover:hold");
  }
  const hold = f.run("hold", { SEAL: String(until) });
  expect(hold.code, hold.messages).toBe(0);
  expect(f.text(f.state + "/journal")).toContain(` ${f.nowMs()} ${until} null -`);
  f.advance(grant - 1);
  expect(f.run("prepare").trace).not.toMatch(/cutover:begin|push/);
  f.advance(1);
  const prepare = f.run("prepare");
  expect(prepare.code, prepare.messages).toBe(0);
  expect(f.run("certify").code).toBe(0);

  const g = fresh();
  expect(g.run("arm", { MS: "1", ...patch({ ...busy, paymentHeld: false }, "installed holding") }).code).toBe(0);
  g.advance(warmup);
  expect(g.run("hold").trace).not.toContain("cutover:hold");
  const receipt = g.home + "/receipt";
  g.put(receipt, JSON.stringify({ ...JSON.parse(g.text(receipt)), storageUntil: g.nowMs() + 1001 }));
  expect(g.run("hold", { TICK: "yes", MS: "1000" }).code).toBe(0);
  g.advance(1);
  expect(g.run("prepare").trace).not.toMatch(/cutover:begin|push/);
  g.advance(1);
  expect(g.run("prepare").code).toBe(0);
}, 15000);

it("refuses a future arm stamp, early seal, excessive grant or busy close before the next write", () => {
  const future = fresh().run("arm", { MS: "1000" });
  expect(future.trace).toContain("committed cutover:arm");
  expect(future.code).not.toBe(0);
  for (const early of [true, false]) {
    const f = fixture("staging", "armed");
    const stop = f.run("hold", early ? { MS: "-1" } : { SEAL: String(f.nowMs() + 65 * 60_000 + 1) });
    expect(stop.trace).toContain("committed cutover:hold");
    expect(stop.code).not.toBe(0);
    expect(f.run("prepare").trace).not.toMatch(/push|cutover:begin/);
  }
  const stopped = fixture("staging", "held").run("prepare", patch({ workClear: false }, "committed cutover:begin"));
  expect(stopped.trace).toContain("committed cutover:begin");
  expect(stopped.trace).not.toContain("push preparing");
}, 10000);

it("leaves ingress open when work arrives between preflight and begin, then aborts without replay", () => {
  const f = fixture("staging", "held");
  const journal = f.state + "/journal";
  const closing = f.text(journal).replace(" held ", " closing ");
  const stop = f.run("prepare", { LATE_WORK: "yes" });
  expect(stop.code).not.toBe(0);
  expect(stop.trace).toMatch(/status.*cutover:begin.*rejected busy/s);
  expect(stop.trace.match(/^cutover:begin$/gm)).toHaveLength(1);
  expect(stop.trace).not.toMatch(/committed|push/);
  expect(f.text(journal)).toBe(closing);
  expect(f.text(f.home + "/mode")).toBe("holding");
  expect(JSON.parse(f.text(f.home + "/receipt")).closedAt).toBeNull();
  const retry = f.run("prepare");
  expect(retry.code).not.toBe(0);
  expect(retry.trace).not.toMatch(/cutover:|push/);

  const unknown = f.run("rollback", { GUARD: "rpc" });
  expect(unknown.code).not.toBe(0);
  expect(unknown.trace).toMatch(/pg fence.*status/s);
  expect(unknown.trace).not.toMatch(/reverse |import|cutover:|push|restart|pause false|smoke/);
  const changed = f.run("rollback", { EDITS: '{"table":"members"}' });
  expect(changed.code).not.toBe(0);
  expect(changed.trace).toContain("reverse T0.zip");
  expect(changed.trace).not.toMatch(/import|cutover:|push|restart|pause false|smoke/);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/pg fence.*busy observing closedAt=null.*reverse T0.zip.*push live.*smoke convex/s);
  expect(back.trace).not.toMatch(/import|cutover:|push preparing/);
}, 10000);

it("requires one exact ready preparation before pause and again before the frozen push", () => {
  const f = fixture();
  for (const change of [{ mode: "writable", drained: false }, { mode: "observing" }, { mode: "other" }, { target: "production" },
    { cycle: "0".repeat(64) }, { revision: "c".repeat(40) }, { evidence: f.cycle }, { evidence: null }, { heldAt: 1796999999000 },
    { armedAt: 1796999999000 }, { storageUntil: f.nowMs() }, { jobsClear: false }, { workClear: false }, { jobsClear: 1 },
    { closedAt: f.nowMs() + 1 }, { paymentsClear: false }, { paymentHeld: false }, { drained: false }, { cronGuard: 1 },
    { cronsPaused: true }, { storageFrozen: true }]) {
    const result = f.run("switch", { GUARD: "patch", PATCH: JSON.stringify(change) });
    expect(result.code).not.toBe(0);
    expect(result.trace).not.toMatch(/pause true|push|restart/);
  }
  for (const FIELD of ["protocol", "cycle", "armedAt", "storageUntil", "jobsClear", "workClear", "paymentHeld",
    "heldAt", "closedAt", "evidence", "drained", "paymentsClear", "authFrozen"]) {
    expect(f.run("switch", { GUARD: "missing", FIELD }).trace).not.toContain("pause true");
  }
  const interrupted = f.run("switch", { GUARD: "patch", AFTER: "pause true", PATCH: '{"revision":"wrong"}' });
  expect(interrupted.trace).toContain("pause true");
  expect(interrupted.trace).not.toContain("push frozen");
  expect(f.run("rollback", { GUARD: "patch", PATCH: '{"cycle":"wrong"}' }).trace).not.toMatch(/push|restart|pause false/);
  expect(f.run("rollback").code).toBe(0);
}, 25000);

for (const [phase, action, failure] of [
  ["new", "arm", "push holding.json"], ["new", "arm", "installed holding"],
  ["new", "arm", "cutover:arm"], ["new", "arm", "committed cutover:arm"],
  ["armed", "hold", "cutover:hold"], ["armed", "hold", "committed cutover:hold"],
  ["held", "prepare", "cutover:begin"], ["held", "prepare", "committed cutover:begin"],
  ["held", "prepare", "push preparing.json"], ["held", "prepare", "installed preparing"],
  ["prepared", "certify", "cutover:certify"], ["prepared", "certify", "committed cutover:certify"],
] as const) {
  it(`aborts after ${failure} without importing or repeating a mutation`, () => {
    const f = fixture("staging", phase);
    const stop = f.run(action, { FAIL: failure, CODE: "signal" });
    expect(stop.code).not.toBe(0);
    expect(stop.trace).toContain(failure);
    expect(f.run(action).code).not.toBe(0);
    // Once thaw has begun, the other side of a previously ambiguous write is no longer plausible.
    const stamped = failure.startsWith("committed");
    const changed = failure.endsWith("cutover:arm")
      ? { armedAt: stamped ? null : f.nowMs(), storageUntil: stamped ? null : f.nowMs() }
      : failure.endsWith("cutover:begin") ? { closedAt: stamped ? null : f.nowMs() }
      : failure.endsWith("cutover:certify") ? { evidence: stamped ? null : f.proof } : null;
    const back = f.run("rollback", changed ? { FAIL: "installed live" } : {});
    expect(back.trace).toMatch(/pg fence.*reverse T0/s);
    expect(back.trace).not.toMatch(/import|pause true|cutover:|push frozen/);
    if (changed) {
      expect(back.code).not.toBe(0);
      expect(back.trace).toContain("installed live");
      const mismatch = f.run("rollback", patch(changed));
      expect(mismatch.code).not.toBe(0);
      expect(mismatch.trace).not.toMatch(/push|restart|pause false|smoke/);
      const retry = f.run("rollback");
      expect(retry.code, retry.messages).toBe(0);
      expect(retry.trace).toContain("smoke convex");
      expect(retry.trace).not.toMatch(/reverse |import|push|cutover:/);
    } else {
      expect(back.code, back.messages).toBe(0);
      expect(back.trace).toContain("smoke convex");
    }
    expect(f.text(f.home + "/mode")).toBe("live");
    expect(f.run("arm").code).not.toBe(0);
    expect(f.run("hold").code).not.toBe(0);
  }, 10000);
}

it("pins a lost seal through thaw, but permits unsealed grant growth and never clears active work", () => {
  for (const sealed of [false, true]) {
    const f = fixture("staging", "armed");
    const lost = f.run("hold", { FAIL: sealed ? "committed cutover:hold" : "cutover:hold" });
    expect(lost.code).not.toBe(0);
    const until = f.nowMs() + 1000;
    if (sealed) {
      const stop = f.run("rollback", patch({ paymentHeld: false }));
      expect(stop.code).not.toBe(0);
      expect(stop.trace).not.toMatch(/push live|restart|smoke/);
    }
    const interrupted = f.run("rollback", { ...patch({ ...busy, paymentHeld: sealed }), FAIL: "installed live" });
    expect(interrupted.trace).not.toMatch(/cutover:|import/);
    expect(interrupted.trace).toContain("installed live");
    expect(interrupted.code).not.toBe(0);
    if (sealed) {
      for (const change of [{ paymentHeld: false }, { storageUntil: until }, { heldAt: null }]) {
        const stop = f.run("rollback", patch(change));
        expect(stop.code).not.toBe(0);
        expect(stop.trace).not.toMatch(/push|restart|smoke/);
      }
    } else {
      const invented = f.run("rollback", patch({ heldAt: f.nowMs() }));
      expect(invented.code).not.toBe(0);
      expect(invented.trace).not.toMatch(/push|restart|smoke/);
    }
    const retry = f.run("rollback", patch({ ...busy, paymentHeld: sealed, ...(!sealed && { storageUntil: until }) }));
    expect(retry.code, retry.messages).toBe(0);
    expect(retry.trace).not.toMatch(/import|cutover:|push|reverse /);
  }
}, 15000);

it("rechecks expiring grants before seal and between closing and the preparing push", () => {
  const f = fixture("staging", "armed");
  const late = f.run("hold", { EXPIRE_AFTER: "status" });
  expect(late.trace).toContain("status");
  expect(late.trace).not.toContain("cutover:hold");
  const g = fixture("staging", "held");
  const closed = g.run("prepare", { EXPIRE_AFTER: "committed cutover:begin" });
  expect(closed.trace).toContain("committed cutover:begin");
  expect(closed.trace).not.toContain("push preparing");
  expect(g.run("rollback").code).toBe(0);
}, 10000);

it("rejects changed artifacts, expired grants and an interrupted thaw with the wrong revision", () => {
  const f = fresh();
  for (const mode of ["live", "holding", "preparing", "frozen"]) {
    f.put(`${f.state}/${mode}.json`, "wrong");
    expect(f.run("arm").code).not.toBe(0);
    f.put(`${f.state}/${mode}.json`, mode);
  }
  const expired = f.run("arm", { EXPIRE_AFTER: "installed holding" });
  expect(expired.trace).toContain("installed holding");
  expect(expired.trace).not.toContain("cutover:arm");
  expect(f.run("rollback", { EDITS: '{"table":"members"}' }).trace).not.toContain("push live");
  const lost = f.run("rollback", { FAIL: "installed live" });
  expect(lost.code).not.toBe(0);
  expect(lost.trace).toContain("push live");
  expect(f.run("rollback", { GUARD: "patch", PATCH: '{"revision":"wrong"}' }).trace).not.toMatch(/push|restart|smoke/);
  const restored = f.run("rollback");
  expect(restored.code, restored.messages).toBe(0);
  expect(restored.trace).not.toMatch(/reverse|import|push live/);
}, 10000);

it("fences a wrong cycle after exposure without applying or reversing it", () => {
  const f = fixture();
  const wrong = { cycle: "0".repeat(64) };
  const stop = f.run("switch", patch(wrong, "restart gdgoc-web.service"));
  expect(stop.code).not.toBe(0);
  expect(stop.trace).toContain("restart gdgoc-web.service");
  expect(stop.trace).not.toMatch(/export|apply|pg resume/);
  const back = f.run("rollback", patch(wrong));
  expect(back.code).not.toBe(0);
  expect(back.trace).toContain("pg fence");
  expect(back.trace).not.toMatch(/export|reverse |import|push live|restart|pause false/);
  expect(f.run("rollback").code).toBe(0);
}, 10000);

it("stops on expiry after pause, and allows PG pending payments only after verified import", () => {
  const f = fixture();
  const late = f.run("switch", { EXPIRE_AFTER: "pause true" });
  expect(late.trace).toContain("pause true");
  expect(late.trace).not.toContain("push frozen");
  expect(f.run("rollback").code).toBe(0);
  const g = fixture();
  expect(g.run("switch").code).toBe(0);
  expect(g.run("rollback", patch({ paymentsClear: false })).trace).not.toContain("import");
  const back = g.run("rollback", { AFTER: "import", GUARD: "patch", PATCH: '{"paymentsClear":false}' });
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/import.*export observed.*push live/s);
}, 10000);

it("holds the worker, serves webhooks before delta and fences all writers before reverse", () => {
  const f = fixture();
  const forward = f.run("switch");
  expect(forward.code, forward.messages).toBe(0);
  expect(forward.trace).toMatch(/pause true.*push frozen.*pg drain.*disable --now gdgoc-api-worker.*restart gdgoc-web.*export T1.zip.*apply.*enable --now gdgoc-api-worker.*pg resume.*smoke elysia/s);
  expect(forward.trace).toMatch(/map T0.zip.*map T1.zip.*apply/s);
  expect(forward.trace).not.toMatch(/cf |disable --now gdgoc-api\.service/);
  expect(f.link()).toBe("builds/elysia");
  expect(f.run("switch").code).not.toBe(0);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/pg pause.*disable --now gdgoc-api.service.*pg drain.*disable --now gdgoc-api-worker.*pg fence.*pg verify.*export TARGET.zip.*reverse T1.zip.*import.*push live.*restart gdgoc-web.*pause false.*smoke convex/s);
  expect(back.trace).toMatch(/map TARGET.zip.*map OUT.zip.*import.*map observed.zip/s);
  expect(back.trace).not.toContain("cf ");
  expect(f.link()).toBe("builds/convex");
  expect(f.run("rollback").code).not.toBe(0);
}, 10000);

it("stops a switch whose drain refuses before moving any traffic and rolls it back", () => {
  const f = fixture();
  const forward = f.run("switch", { FAIL: "pg drain" });
  expect(forward.code).not.toBe(0);
  expect(forward.messages).toContain("cutover stopped: drain pending jobs including one-offs");
  expect(forward.trace).toContain("pg drain");
  expect(forward.trace).not.toMatch(/disable --now gdgoc-api-worker|restart gdgoc-web|export T1|apply/);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/pg pause.*disable --now gdgoc-api.service.*pg drain.*disable --now gdgoc-api-worker.*pg fence.*pg verify/s);
  expect(f.link()).toBe("builds/convex");
}, 10000);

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
  const legacy = fixture();
  legacy.put(legacy.state + "/journal", `${legacy.hash(legacy.plan)} certified T0 1797000000000 1797006300000 ${legacy.proof}`);
  expect(legacy.run("switch").code).not.toBe(0);
  expect(legacy.run("rollback").code).not.toBe(0);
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
}, 10000);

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
}, 10000);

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
}, 10000);

it("refuses to infer a live backend from a failed or incomplete freeze probe", () => {
  const f = fixture();
  expect(f.run("switch", { AUTH: "false" }).code).not.toBe(0);
  for (const fault of [{ FAIL: "status" }, { GUARD: "rpc" }, { GUARD: "empty" }, { GUARD: "malformed" }, { GUARD: "multiple" },
    { AUTH: "false" }, patch({ drained: false }), patch({ cronsPaused: false }), patch({ jobsClear: false }), patch({ workClear: false })]) {
    const back = f.run("rollback", fault);
    expect(back.code).not.toBe(0);
    expect(back.trace).toContain("pg fence");
    expect(back.trace.match(/^status$/gm)).toHaveLength(1);
    expect(back.trace).not.toMatch(/reverse |import|push live|restart|pause false/);
  }
}, 15000);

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
    '{"workClear":false}', '{"jobsClear":false}', '{"paymentHeld":false}', '{"cycle":"wrong"}',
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
}, 20000);

it("limits production exposure to the named WIB windows, not future daily openings", () => {
  const f = fixture("production");
  for (const WIB of ["2026121501", "2026121521", "2026121523", "2026121600", "2026121605", "2026121614", "2026121622",
    "2026121700", "2026121702", "2026121704", "2026121801", "2027010601", "2027010702", "2027010801", "2028010701"]) {
    const blocked = f.run("switch", { WIB });
    expect(blocked.code).not.toBe(0);
    expect(blocked.trace).toBe("");
  }
  for (const WIB of ["2026121601", "2026121602", "2026121603", "2026121604", "2026121701"]) {
    expect(fixture("production").run("switch", { WIB }).code, WIB).toBe(0);
  }
  expect(f.run("switch", { WIB: "2027010701" }).code).toBe(0);
  expect(f.run("rollback", { WIB: "2027010801" }).code).toBe(0);
  const late = fixture("production").run("switch", { LATE: "yes" });
  expect(late.code).not.toBe(0);
  expect(late.trace).toContain("push frozen");
  expect(late.trace).not.toMatch(/cf update|restart|apply/);
}, 10000);

// Each fault starts from its own certified checkpoint and exercises a full rollback.
it.each(["restart gdgoc-web.service", "export T1.zip", "apply"])("uses T0 after %s fails", (fail) => {
  const f = fixture();
  const result = f.run("switch", { FAIL: fail, CODE: "2" });
  expect(result.code).not.toBe(0);
  expect(result.trace).not.toContain("pg resume");
  expect(f.link()).toBe("builds/elysia");
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toContain("reverse T0.zip");
}, 5000);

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
}, 15000);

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
}, 10000);

it("resolves lost import acknowledgement without a second replacement", () => {
  const f = fixture();
  expect(f.run("switch").code).toBe(0);
  expect(f.run("rollback", { FAIL: "export observed.zip" }).code).not.toBe(0);
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).not.toContain("import");
  expect(back.trace).toMatch(/export recovery.*map recovery.*push live/s);
}, 10000);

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
}, 15000);
