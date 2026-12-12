import { Elysia } from "elysia";
import { sessionCache } from "../auth/options";
import { type Identity, runQuery } from "../functions";
import type { RouteDeps } from "../routes";
import { broadcast, topicPattern } from "./notices";
import { canSubscribe } from "./topics";

type Tab = { identity: Identity; subscriptions: Map<string, symbol>; expiry?: ReturnType<typeof setTimeout> };
const maxTopics = 32;

export function liveRoutes(deps: RouteDeps) {
  const { siteUrl, leagueUrl } = deps.config;
  const trusted = [new URL(siteUrl).origin, ...(leagueUrl ? [new URL(leagueUrl).origin] : [])];
  const tabs = new WeakMap<Request, Tab>();
  return new Elysia().ws("/live", {
    detail: { hide: true },
    async beforeHandle({ request }) {
      if (!trusted.includes(request.headers.get("origin") ?? "")) return new Response(null, { status: 403 });
      const identity = await deps.identityOf(request);
      if (!identity?.sessionId || !await runQuery(deps, identity, canSubscribe, { topic: `member:${identity.subject}` })) {
        return new Response(null, { status: 401 });
      }
      tabs.set(request, { identity, subscriptions: new Map() });
    },
    open(ws) {
      const tab = tabs.get(ws.data.request);
      if (!tab) return ws.close(1008);
      // Reconnect with the current cookie and recheck all permissions within the HTTP session cache window.
      tab.expiry = setTimeout(() => ws.close(4001, "Refresh session"), sessionCache.cookieCache.maxAge * 1000);
      ws.subscribe(broadcast);
    },
    close(ws) {
      const tab = tabs.get(ws.data.request);
      clearTimeout(tab?.expiry);
      tab?.subscriptions.clear();
      tabs.delete(ws.data.request);
    },
    async message(ws, data) {
      const tab = tabs.get(ws.data.request);
      if (!tab) return ws.close(1008);
      if (!data || typeof data !== "object" || !("topic" in data) || !("type" in data)
        || typeof data.topic !== "string" || !topicPattern.test(data.topic)) {
        ws.send({ type: "refused" });
        return;
      }
      const { type, topic } = data;
      const { subscriptions, identity } = tab;
      if (type === "unsubscribe") {
        subscriptions.delete(topic);
        ws.unsubscribe(topic);
        return;
      }
      if (type !== "subscribe" || (!subscriptions.has(topic) && subscriptions.size >= maxTopics)) {
        ws.send({ type: "refused", topic });
        return;
      }
      // A tab may navigate away before the database answers. Never resurrect an unsubscribed topic.
      const revision = Symbol();
      subscriptions.set(topic, revision);
      try {
        const allowed = await runQuery(deps, identity, canSubscribe, { topic });
        if (subscriptions.get(topic) !== revision) return;
        if (allowed) ws.subscribe(topic);
        else {
          subscriptions.delete(topic);
          ws.unsubscribe(topic);
        }
        ws.send({ type: allowed ? "subscribed" : "refused", topic });
      } catch {
        ws.close(1011);
      }
    },
  });
}
