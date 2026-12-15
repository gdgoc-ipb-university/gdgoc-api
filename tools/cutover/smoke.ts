import { leaguePaymentStatuses } from "../../src/db/schema/league";

// Never follow a redirect with the member's cookie or bot key.
async function check(url: string, options: RequestInit = {}, status = 200) {
  const result = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (result.status !== status) throw Error();
  return result;
}

async function live(api: string, origin: string, cookie: string, topic: string) {
  const Socket = WebSocket as typeof WebSocket & { new (url: string, options: Bun.WebSocketOptions): WebSocket };
  const socket = new Socket(api.replace(/^http/, "ws") + "/live", { headers: { origin, cookie } });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(reject, 8000);
  try {
    socket.onopen = () => socket.send(JSON.stringify({ type: "subscribe", topic }));
    socket.onclose = socket.onerror = () => reject();
    socket.onmessage = ({ data }) => {
      try {
        const reply = JSON.parse(data);
        if (reply.type === "subscribed" && reply.topic === topic) resolve();
        else reject();
      } catch { reject(); }
    };
    await promise;
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

// A successful read returns null for members without a visible attempt, not a missing value.
function checkPayment(value: unknown) {
  if (value === null) return;
  if (typeof value !== "object" || !("status" in value) || !leaguePaymentStatuses.some(status => status === value.status)) throw Error();
}

async function smoke(elysia: boolean) {
  const { SITE_URL: web, LEAGUE_URL: league, API_URL: api, CUTOVER_CONVEX: convex,
    CUTOVER_SITE: site, BOT_READ_KEY: key, CUTOVER_COOKIE: cookie } = process.env;
  if (!web || !league || !api || !convex || !site || !key || !cookie) throw Error();
  for (const host of [web, league]) {
    const page = await check(host + "/");
    if (!page.headers.get("content-type")?.includes("text/html")) throw Error();
    await page.body?.cancel();
  }
  const auth = { headers: { cookie } };
  const session = await (await check(web + "/api/auth/get-session", auth)).json();
  if (!session?.user?.id || !session.session) throw Error();
  const bot = await check(site + "/bot/v1/programs", { headers: { authorization: `Bearer ${key}` } });
  if (!Array.isArray((await bot.json()).programs)) throw Error();
  const unsigned = await check(site + "/league/payments/ngonlenin", { method: "POST", body: "{}" }, 400);
  if ((await unsigned.json()).error !== "invalid_signature") throw Error();
  const post = { method: "POST", headers: { "content-type": "application/json" } };
  if (elysia) {
    const payment = await check(api + "/leaguePayments/current", {
      ...post, headers: { ...post.headers, cookie }, body: "{}",
    });
    checkPayment(await payment.json());
    await live(api, league, cookie, `member:${session.user.id}`);
  } else {
    const { token } = await (await check(web + "/api/auth/convex/token", auth)).json();
    if (!token) throw Error();
    const result = await check(convex + "/api/query", {
      ...post, headers: { ...post.headers, authorization: `Bearer ${token}` },
      body: JSON.stringify({ path: "leaguePayments:current", args: {}, format: "json" }),
    });
    const payment = await result.json();
    if (payment.status !== "success") throw Error();
    checkPayment(payment.value);
  }
}

if (import.meta.main) {
  try { await smoke(process.argv[2] === "elysia"); }
  catch { process.exitCode = 1; }
}
