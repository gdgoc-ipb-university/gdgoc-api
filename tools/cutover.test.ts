import { expect, it } from "bun:test";
import { fixture } from "./cutover.fixture";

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
  expect(f.run("rollback").code).not.toBe(0);
  f.put(f.state + "/T0.zip", "wrong");
  expect(f.run("switch").trace).not.toContain("pause true");
});

it("only changes the production tunnel after approval, restoring it after import", () => {
  const f = fixture("production");
  expect(f.run("switch", {}, f.approval("switch").replace("Aldio", "rehearsal")).trace).toBe("");
  const switched = f.run("switch");
  expect(switched.code, switched.messages).toBe(0);
  expect(switched.trace).toMatch(/push frozen.*cf update.*cf get.*restart gdgoc-web.*apply/s);
  expect(f.text(f.home + "/ingress")).toContain(":3340");
  const back = f.run("rollback");
  expect(back.code, back.messages).toBe(0);
  expect(back.trace).toMatch(/import.*cf update.*push live/s);
  expect(f.text(f.home + "/ingress")).toContain(":3211");
  expect(f.text(f.home + "/ingress")).toContain("http_status:404");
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
