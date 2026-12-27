import { afterEach, describe, expect, it, spyOn, mock } from "bun:test";
import { addGuildMember, currentUser, dmChannel, isRetryable, memberRoles, messageFiles, retryAfter, retryDelays, setMemberRole } from "./api";

const member = { guildId: "900000000000000001", userId: "111", accessToken: "user-token", botToken: "bot-token" };
function answer(response: Response | Error) {
  mock.restore();
  return spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
    if (response instanceof Error) throw response;
    return response;
  }, { preconnect: fetch.preconnect }));
}

afterEach(() => mock.restore());

describe("the files of a DM (gdgoc-web#938)", () => {
  const file = { id: "1", filename: "layar.png", content_type: "image/png", size: 1200, width: 800, height: 600, url: "https://cdn.discordapp.com/attachments/1/2/layar.png?ex=1&is=2&hm=3" };

  it("opens the bot's DM with someone", async () => {
    answer(Response.json({ id: "555", type: 1 }));
    expect(await dmChannel({ userId: "111", botToken: "bot-token" })).toEqual({ ok: true, status: 200, data: "555" });
    expect(fetch).toHaveBeenCalledWith("https://discord.com/api/v10/users/@me/channels", expect.objectContaining({ method: "POST", body: JSON.stringify({ recipient_id: "111" }) }));
  });

  it("passes on what each file is, and no address off Discord's own hosts", async () => {
    const elsewhere = ["https://evil.example.com/layar.png", "http://cdn.discordapp.com/layar.png", "https://cdn.discordapp.com.example.com/x", "https://cdn.discordapp.com:8443/x", "javascript:alert(1)", "bukan alamat"];
    answer(Response.json({ id: "9", content: "Rahasia", attachments: [
      file, { ...file, id: "2", filename: "tugas.pdf", content_type: undefined, width: null, height: undefined, url: "https://media.discordapp.net/attachments/1/3/tugas.pdf" },
      ...elsewhere.map((url) => ({ ...file, url })),
    ] }));
    const read = await messageFiles({ channelId: "555", messageId: "9", botToken: "bot-token" });
    expect(read).toEqual({ ok: true, status: 200, data: [
      { kind: "file", id: "1", name: "layar.png", type: "image/png", size: 1200, width: 800, height: 600, url: file.url },
      { kind: "file", id: "2", name: "tugas.pdf", type: null, size: 1200, width: null, height: null, url: "https://media.discordapp.net/attachments/1/3/tugas.pdf" },
    ] });
    expect(fetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/555/messages/9", expect.objectContaining({ method: "GET" }));
  });

  it("gives each sticker format its address, after the files, and none for Lottie (gdgoc-web#944)", async () => {
    const still = (id: string) => `https://media.discordapp.net/stickers/${id}.webp?size=320`;
    answer(Response.json({ id: "9", attachments: [file], sticker_items: [
      { id: "11", name: "Diam", format_type: 1 }, { id: "12", name: "Gerak", format_type: 2 }, { id: "13", name: "Wumpus", format_type: 3 }, { id: "14", name: "Hore", format_type: 4 },
      { id: "15", name: "Baru", format_type: 9 }, { id: "../16", name: "Aneh", format_type: 1 },
    ] }));
    const read = await messageFiles({ channelId: "555", messageId: "9", botToken: "bot-token" });
    expect(read.ok && read.data.slice(1)).toEqual([
      { kind: "sticker", id: "11", name: "Diam", url: "https://cdn.discordapp.com/stickers/11.png", still: still("11") },
      { kind: "sticker", id: "12", name: "Gerak", url: "https://cdn.discordapp.com/stickers/12.png", still: still("12") },
      { kind: "sticker", id: "13", name: "Wumpus", url: null, still: null },
      { kind: "sticker", id: "14", name: "Hore", url: "https://media.discordapp.net/stickers/14.gif", still: still("14") },
      { kind: "sticker", id: "15", name: "Baru", url: null, still: null },
    ]);
  });
});

describe("Discord REST calls", () => {
  it("reads the account behind a member's token", async () => {
    answer(Response.json({ id: "111", username: "temanuji", global_name: "Teman", email: null }));
    expect(await currentUser("user-token")).toEqual({ ok: true, status: 200, data: { id: "111", username: "temanuji" } });
    expect(fetch).toHaveBeenCalledWith("https://discord.com/api/v10/users/@me", expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ authorization: "Bearer user-token", "user-agent": expect.stringMatching(/^DiscordBot \(/) }),
    }));
  });

  it("treats added and already a member alike", async () => {
    answer(new Response(null, { status: 204 }));
    expect(await addGuildMember(member)).toEqual({ ok: true, status: 204, data: null });
    answer(Response.json({ user: { id: "111" } }, { status: 201 }));
    expect(await addGuildMember(member)).toEqual({ ok: true, status: 201, data: null });
  });

  it("returns how long a 429 asks to wait, from the body or the header", async () => {
    answer(Response.json({ message: "You are being rate limited.", retry_after: 1.234, global: false }, { status: 429 }));
    const limited = await addGuildMember(member);
    expect(limited).toEqual({ ok: false, status: 429, message: "You are being rate limited.", retryAfterMs: 1234 });
    if (!limited.ok) expect(isRetryable(limited)).toBe(true);
    answer(new Response("slow down", { status: 429, headers: { "retry-after": "3" } }));
    expect(await addGuildMember(member)).toMatchObject({ status: 429, retryAfterMs: 3000 });
  });

  it("keeps Discord's error code, and calls a network failure status 0", async () => {
    answer(Response.json({ message: "Missing Permissions", code: 50013 }, { status: 403 }));
    const refused = await addGuildMember(member);
    expect(refused).toEqual({ ok: false, status: 403, code: 50013, message: "Missing Permissions" });
    if (!refused.ok) expect(isRetryable(refused)).toBe(false);
    answer(new TypeError("fetch failed"));
    const offline = await currentUser("user-token");
    expect(offline).toEqual({ ok: false, status: 0, message: "fetch failed" });
    if (!offline.ok) expect(isRetryable(offline)).toBe(true);
  });

  it("never puts anything but Discord IDs into the path", async () => {
    answer(new Response(null, { status: 204 }));
    expect(await addGuildMember({ ...member, userId: "../../users/@me" })).toMatchObject({ ok: false, status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads a member's roles with the bot's token", async () => {
    answer(Response.json({ user: { id: "111" }, roles: ["1570125291073048617"], nick: null }));
    expect(await memberRoles({ guildId: member.guildId, userId: "111", botToken: "bot-token" })).toEqual({ ok: true, status: 200, data: ["1570125291073048617"] });
    expect(fetch).toHaveBeenCalledWith("https://discord.com/api/v10/guilds/900000000000000001/members/111", expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ authorization: "Bot bot-token" }),
    }));
    answer(Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 }));
    expect(await memberRoles({ guildId: member.guildId, userId: "111", botToken: "bot-token" })).toEqual({ ok: false, status: 404, code: 10007, message: "Unknown Member" });
  });

  it("gives and takes one role, with the reason in the server's audit log", async () => {
    const request = answer(new Response(null, { status: 204 }));
    const role = { guildId: member.guildId, userId: "111", roleId: "1570125291073048617", botToken: "bot-token" };
    expect(await setMemberRole({ ...role, give: true })).toEqual({ ok: true, status: 204, data: null });
    expect(await setMemberRole({ ...role, give: false })).toEqual({ ok: true, status: 204, data: null });
    const [[givenUrl, given], [, taken]] = request.mock.calls as [string, RequestInit][];
    expect(givenUrl).toBe("https://discord.com/api/v10/guilds/900000000000000001/members/111/roles/1570125291073048617");
    expect([given.method, taken.method]).toEqual(["PUT", "DELETE"]);
    expect(decodeURIComponent((given.headers as Record<string, string>)["x-audit-log-reason"])).toMatch(/Sinkronisasi peran/);
    expect(await setMemberRole({ ...role, roleId: "../../..", give: true })).toMatchObject({ ok: false, status: 400 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("waits as a 429 asks, backs off after other passing failures, and gives up on the rest", () => {
    expect(retryAfter({ ok: false, status: 429, message: "", retryAfterMs: 2500 }, 0)).toBe(2500);
    expect(retryAfter({ ok: false, status: 429, message: "" }, 0)).toBe(1000);
    expect(retryAfter({ ok: false, status: 502, message: "" }, 1)).toBe(retryDelays[1]);
    expect(retryAfter({ ok: false, status: 0, message: "" }, retryDelays.length)).toBeNull();
    expect(retryAfter({ ok: false, status: 403, message: "", code: 50013 }, 0)).toBeNull();
  });
});
