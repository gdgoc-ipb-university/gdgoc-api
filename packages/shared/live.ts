/** Browser side of /live. Create once per tab, beside the site's QueryClient. No connection until the first effect. */
type Cancel = () => void;
type Watch = { query: string; refetch: () => void; paymentCodeLive: boolean };
type Socket = Pick<WebSocket, "send" | "close" | "onopen" | "onmessage" | "onclose">;
type Browser = {
  connect(url: string): Socket;
  after(ms: number, task: () => void): Cancel;
};
const browser: Browser = {
  connect: (url) => new WebSocket(url),
  after(ms, task) {
    const timer = setTimeout(task, ms);
    return () => clearTimeout(timer);
  },
};

export function createLiveClient(apiUrl: string, runtime = browser) {
  const url = new URL("/live", apiUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else throw new Error("The live client requires an HTTP(S) API URL");
  const topics = new Map<string, Set<Watch>>();
  const active = new Set<string>();
  let socket: Socket | null = null;
  let connected = false;
  let retryMs = 1_000;
  let cancelRetry: Cancel | undefined, cancelPoll: Cancel | undefined;

  function send(type: "subscribe" | "unsubscribe", topic: string) {
    if (connected) socket?.send(JSON.stringify({ type, topic }));
  }

  // A payment can change while the socket is opening or down. Reconnect attempts must not restart this clock.
  const waitingPayments = () => [...topics].flatMap(([topic, watches]) => active.has(topic) ? [] :
    [...watches].filter(({ paymentCodeLive, query }) => paymentCodeLive && query === "leaguePayments.current"));
  function pollPayments() {
    if (!waitingPayments().length) {
      cancelPoll?.();
      cancelPoll = undefined;
    } else if (!cancelPoll) {
      cancelPoll = runtime.after(5_000, () => {
        cancelPoll = undefined;
        for (const watch of waitingPayments()) watch.refetch();
        pollPayments();
      });
    }
  }

  function retry() {
    if (!topics.size || cancelRetry) return;
    cancelRetry = runtime.after(retryMs, () => { cancelRetry = undefined; open(); });
    retryMs = Math.min(30_000, retryMs * 2);
  }

  function open() {
    let current: Socket;
    try { current = runtime.connect(url.href); } catch { retry(); return; }
    socket = current;
    current.onopen = () => {
      if (socket !== current) return;
      connected = true;
      retryMs = 1_000;
      for (const topic of topics.keys()) send("subscribe", topic);
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = null;
      connected = false;
      active.clear();
      pollPayments();
      retry();
    };
    current.onmessage = ({ data }) => {
      if (socket !== current || typeof data !== "string") return;
      let message: unknown;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || typeof message !== "object") return;
      const type = "type" in message ? message.type : undefined;
      if (type === "refresh") {
        for (const topic of active) for (const watch of topics.get(topic) ?? []) watch.refetch();
        return;
      }
      if (!("topic" in message) || typeof message.topic !== "string") return;
      const { topic } = message;
      const watches = topics.get(topic);
      if (!watches) return;
      if (type === "subscribed") {
        // Refetch after the acknowledgement so no write between the HTTP read and the subscription is lost.
        active.add(topic);
        pollPayments();
        for (const watch of watches) watch.refetch();
      } else if (type === "refused") {
        active.delete(topic);
        pollPayments();
      } else if (active.has(topic) && "queries" in message && Array.isArray(message.queries)) {
        for (const watch of watches) if (message.queries.includes(watch.query)) watch.refetch();
      }
    };
  }

  /** A topic can serve several mounted screens. Keep its subscription until the last one unmounts. */
  return function subscribe(topic: string, query: string, refetch: () => void, paymentCodeLive = false): Cancel {
    const watch = { query, refetch, paymentCodeLive };
    const watches = topics.get(topic) ?? new Set<Watch>();
    watches.add(watch);
    topics.set(topic, watches);
    if (watches.size === 1) send("subscribe", topic);
    if (!socket && !cancelRetry) open();
    pollPayments();
    return () => {
      if (!watches.delete(watch)) return;
      if (!watches.size) {
        topics.delete(topic);
        active.delete(topic);
        send("unsubscribe", topic);
      }
      pollPayments();
      if (topics.size) return;
      cancelRetry?.();
      cancelRetry = undefined;
      retryMs = 1_000;
      connected = false;
      const old = socket;
      socket = null;
      old?.close();
    };
  };
}

// gdgoc-web supplies its own React instance. Importing this file does not load React into the API or open a socket on SSR.
type Hooks = {
  useEffect(effect: () => void | Cancel, dependencies: readonly unknown[]): void;
  useRef<T>(initial: T): { current: T };
};

export function createUseLive(apiUrl: string, { useEffect, useRef }: Hooks, runtime = browser) {
  const subscribe = createLiveClient(apiUrl, runtime);
  return function useLive(topic: string | null, query: string, refetch: () => void, paymentCodeLive = false) {
    const latest = useRef(refetch);
    useEffect(() => { latest.current = refetch; }, [refetch]);
    useEffect(() => {
      if (topic) return subscribe(topic, query, () => latest.current(), paymentCodeLive);
    }, [topic, query, paymentCodeLive]);
  };
}
