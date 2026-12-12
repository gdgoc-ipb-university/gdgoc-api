import { Elysia } from "elysia";
import { type RouteDeps, serve } from "../../routes";
import { overview, facts, addFact, editFact, pinFact, removeFact } from "./facts";

export const gogoRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/gogo" })
  .post("/overview", serve(deps, overview), { body: overview.args, detail: { tags: ["Gogo"] } })
  .post("/facts", serve(deps, facts), { body: facts.args, detail: { tags: ["Gogo"] } })
  .post("/addFact", serve(deps, addFact), { body: addFact.args, detail: { tags: ["Gogo"] } })
  .post("/editFact", serve(deps, editFact), { body: editFact.args, detail: { tags: ["Gogo"] } })
  .post("/pinFact", serve(deps, pinFact), { body: pinFact.args, detail: { tags: ["Gogo"] } })
  .post("/removeFact", serve(deps, removeFact), { body: removeFact.args, detail: { tags: ["Gogo"] } });
