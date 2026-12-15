import { expect, it, mock } from "bun:test";
import { createLiveClient, createUseLive } from "./live";

function browser() {
  let now = 0;
  const pending = new Set<{ at: number; task: () => void }>();
  const sockets: ReturnType<typeof connection>[] = [];
  function advance(ms: number) {
    const until = now + ms;
    for (;;) {
      const next = [...pending].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > until) break;
      now = next.at;
      pending.delete(next);
      next.task();
    }
    now = until;
  }
  function connection(url: string) {
    const sent: unknown[] = [];
    const socket = {
      onopen: null, onmessage: null, onclose: null, close: mock(() => {}),
      send(payload: string) { sent.push(JSON.parse(payload)); },
    } as unknown as WebSocket;
    return {
      url, socket, sent,
      open: () => socket.onopen?.(new Event("open")),
      drop: () => socket.onclose?.(new CloseEvent("close")),
      reply: (message: unknown) => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) })),
    };
  }
  return {
    sockets, advance, pending,
    connect(url: string) {
      const next = connection(url);
      sockets.push(next);
      return next.socket;
    },
    after(ms: number, task: () => void) {
      const timer = { at: now + ms, task };
      pending.add(timer);
      return () => pending.delete(timer);
    },
  };
}

const api = "https://api.example.com";
const topic = "team:42";
const team = "league.mine";
const payment = "leaguePayments.current";

it("shares one socket between screens and invalidates only the named queries on the named topic", () => {
  const tab = browser();
  const watch = createLiveClient(api, tab);
  const home = mock(() => {}), pay = mock(() => {}), board = mock(() => {});
  const stopHome = watch(topic, team, home);
  const stopPay = watch(topic, payment, pay);
  const stopBoard = watch("board:run", "bogorRun.board", board);
  expect(tab.sockets).toHaveLength(1);
  const ws = tab.sockets[0]!;
  expect(ws.url).toBe("wss://api.example.com/live");
  ws.open();
  expect(ws.sent).toEqual([{ type: "subscribe", topic }, { type: "subscribe", topic: "board:run" }]);
  ws.reply({ type: "subscribed", topic });
  ws.reply({ type: "subscribed", topic: "board:run" });
  ws.reply({ topic, queries: [payment, "bogorRun.board"] });
  expect(home).toHaveBeenCalledTimes(1);
  expect(pay).toHaveBeenCalledTimes(2);
  expect(board).toHaveBeenCalledTimes(1);
  ws.reply({ type: "refresh" });
  expect(home).toHaveBeenCalledTimes(2);
  expect(pay).toHaveBeenCalledTimes(3);
  expect(board).toHaveBeenCalledTimes(2);
  stopHome();
  expect(ws.sent).toHaveLength(2);
  stopPay();
  expect(ws.sent.at(-1)).toEqual({ type: "unsubscribe", topic });
  stopBoard();
  expect(ws.socket.close).toHaveBeenCalledTimes(1);
  expect(tab.pending.size).toBe(0);
});

it("resubscribes and refetches all active queries after reconnect, ignoring the old socket", () => {
  const tab = browser();
  const watch = createLiveClient(api, tab);
  const home = mock(() => {}), pay = mock(() => {});
  const stop = watch(topic, team, home);
  const first = tab.sockets[0]!;
  first.open();
  first.reply({ type: "subscribed", topic });
  first.drop();
  const stopPay = watch(topic, payment, pay);
  tab.advance(1000);
  const next = tab.sockets[1]!;
  next.open();
  expect(next.sent).toEqual([{ type: "subscribe", topic }]);
  first.reply({ topic, queries: [team] });
  first.drop();
  expect(home).toHaveBeenCalledTimes(1);
  next.reply({ type: "subscribed", topic });
  expect(home).toHaveBeenCalledTimes(2);
  expect(pay).toHaveBeenCalledTimes(1);
  next.drop();
  stop();
  stopPay();
  tab.advance(60_000);
  expect(tab.sockets).toHaveLength(2);
});

it("polls only a live payment code every five seconds across connection failures", () => {
  const tab = browser();
  const watch = createLiveClient(api, tab);
  const pay = mock(() => {}), expired = mock(() => {}), home = mock(() => {});
  const stop = watch(topic, payment, pay, true);
  watch(topic, team, home, true);
  watch("team:other", payment, expired);
  tab.sockets[0]!.drop();
  tab.advance(1000);
  tab.sockets[1]!.drop();
  tab.advance(3999);
  expect(pay).not.toHaveBeenCalled();
  tab.advance(5001);
  expect(pay).toHaveBeenCalledTimes(2);
  const ws = tab.sockets[2]!;
  ws.open();
  ws.reply({ type: "subscribed", topic });
  tab.advance(10_000);
  expect(pay).toHaveBeenCalledTimes(3);
  expect(home).toHaveBeenCalledTimes(1);
  expect(expired).not.toHaveBeenCalled();
  ws.drop();
  stop();
  tab.advance(10_000);
  expect(pay).toHaveBeenCalledTimes(3);
});

it("opens only in the hook's mounted effect and closes on cleanup", () => {
  const tab = browser();
  const effects: (() => void | (() => void))[] = [];
  const useLive = createUseLive(api, {
    useEffect: (effect) => { effects.push(effect); },
    useRef: (current) => ({ current }),
  }, tab);
  const refetch = mock(() => {});
  useLive(topic, team, refetch);
  expect(tab.sockets).toHaveLength(0);
  const cleanups = effects.map((effect) => effect());
  const ws = tab.sockets[0]!;
  ws.open();
  ws.reply({ type: "subscribed", topic });
  ws.reply({ topic, queries: [team] });
  expect(refetch).toHaveBeenCalledTimes(2);
  for (const cleanup of cleanups) cleanup?.();
  expect(ws.socket.close).toHaveBeenCalledTimes(1);
});
