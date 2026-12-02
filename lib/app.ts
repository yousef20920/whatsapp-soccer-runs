import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { sql } from "./db.js";
import { discord, env, sendDirectMessage, type Interaction } from "./discord.js";

// The NASORY web app (public/app): the same commands as Discord, signed in with a code NasorAI DMs you.
// While it's being tested only organizers (and anyone in APP_TESTERS) can sign in. APP_OPEN=1 opens it to players.

const COOKIE = "nasory_app";
const SESSION_DAYS = 30;
const CODE_MINUTES = 10;
const RESEND_SECONDS = 45;
const MAX_TRIES = 5;
const PERMISSION = { ADMINISTRATOR: 1n << 3n, MANAGE_MESSAGES: 1n << 13n };

export const TESTING_MESSAGE = "The NASORY app is still being tested. Use NasorAI in Discord for now.";

const guildId = () => env("DISCORD_GUILD_ID");
const key = () => createHash("sha256").update(`nasory-app:${env("DISCORD_BOT_TOKEN")}`).digest();
const sign = (text: string) => createHmac("sha256", key()).update(text).digest("base64url");
const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
/** The bot's own user id (a bot token starts with it, base64-encoded). */
export const botId = () => Buffer.from(env("DISCORD_BOT_TOKEN").split(".")[0], "base64").toString("utf8");

// ---- Sessions: a signed cookie holding the Discord user id ----

export function sessionCookie(userId: string): string {
  const expires = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const value = `${userId}.${expires}.${sign(`${userId}.${expires}`)}`;
  return `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearedCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

/** The signed-in Discord user id, or null. */
export function sessionUser(request: Request): string | null {
  const raw = (request.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  const [user, expires, sig] = (raw ?? "").split(".");
  if (!user || !expires || !sig || Number(expires) * 1000 < Date.now()) return null;
  return same(sign(`${user}.${expires}`), sig) ? user : null;
}

// ---- Who's signed in: their server roles decide what they can do, as in Discord ----

interface Member {
  user: { id: string; username: string; global_name?: string | null; avatar?: string | null; bot?: boolean };
  nick?: string | null;
  roles: string[];
}

export interface Viewer {
  id: string;
  name: string;
  avatarUrl: string | null;
  organizer: boolean;
  host: boolean;
  player: boolean;
  member: Member;
  permissions: bigint;
}

const members = new Map<string, { at: number; member: Member | null }>();
async function memberOf(userId: string): Promise<Member | null> {
  const hit = members.get(userId);
  if (hit && Date.now() - hit.at < 30_000) return hit.member;
  let member: Member | null = null;
  try {
    member = await discord<Member>("GET", `/guilds/${guildId()}/members/${userId}`);
  } catch (err) {
    if (!String(err).includes("(404)")) throw err; // not in the server
  }
  members.set(userId, { at: Date.now(), member });
  return member;
}

let server: { at: number; owner: string; roles: Map<string, bigint>; channels: Map<string, string> } | undefined;
async function serverInfo() {
  if (server && Date.now() - server.at < 5 * 60_000) return server;
  const [guild, roles, channels] = await Promise.all([
    discord<{ owner_id: string }>("GET", `/guilds/${guildId()}`),
    discord<{ id: string; permissions: string }[]>("GET", `/guilds/${guildId()}/roles`),
    discord<{ id: string; name: string }[]>("GET", `/guilds/${guildId()}/channels`),
  ]);
  server = {
    at: Date.now(),
    owner: guild.owner_id,
    roles: new Map(roles.map((r) => [r.id, BigInt(r.permissions)])),
    channels: new Map(channels.map((c) => [c.id, c.name])),
  };
  return server;
}

export async function viewerOf(userId: string): Promise<Viewer | null> {
  const member = await memberOf(userId);
  if (!member || member.user.bot) return null;
  const info = await serverInfo();
  let permissions = info.roles.get(guildId()) ?? 0n; // @everyone
  for (const role of member.roles) permissions |= info.roles.get(role) ?? 0n;
  if (info.owner === userId) permissions |= PERMISSION.ADMINISTRATOR;
  const organizer = (permissions & (PERMISSION.ADMINISTRATOR | PERMISSION.MANAGE_MESSAGES)) !== 0n;
  const hostRole = process.env.HOST_ROLE_ID;
  const playerRole = process.env.PLAYER_ROLE_ID;
  return {
    id: userId,
    name: member.nick ?? member.user.global_name ?? member.user.username,
    avatarUrl: member.user.avatar ? `https://cdn.discordapp.com/avatars/${userId}/${member.user.avatar}.png?size=128` : null,
    organizer,
    host: organizer || (!!hostRole && member.roles.includes(hostRole)),
    player: organizer || !playerRole || member.roles.includes(playerRole),
    member,
    permissions,
  };
}

/** While the app is in testing: organizers and listed testers only. */
export function canUseApp(viewer: Viewer): boolean {
  if (process.env.APP_OPEN === "1") return viewer.player;
  const testers = (process.env.APP_TESTERS ?? "").split(",").map((s) => s.trim());
  return viewer.organizer || testers.includes(viewer.id);
}

/** Names of the channels NasorAI talks about, for showing its messages in the app. */
export async function channelNames(ids: (string | undefined)[]): Promise<Record<string, string>> {
  const info = await serverInfo();
  return Object.fromEntries(ids.filter((id): id is string => !!id && info.channels.has(id)).map((id) => [id, info.channels.get(id)!]));
}

/**
 * Lets the web app run a Discord command as this person: same roles and permissions, with the
 * command's options. Replies are collected on `web` instead of sent to Discord.
 */
export function asInteraction(viewer: Viewer, options: Record<string, string | number | undefined> = {}): Interaction & { web: { replies: unknown[] } } {
  return {
    type: 2,
    id: "web",
    token: "",
    application_id: botId(),
    guild_id: guildId(),
    member: { user: viewer.member.user, permissions: String(viewer.permissions), nick: viewer.member.nick, roles: viewer.member.roles },
    data: {
      name: "web",
      options: Object.entries(options)
        .filter(([, value]) => value !== undefined && value !== "")
        .map(([name, value]) => ({ name, type: 3, value: value! })),
    },
    web: { replies: [] },
  };
}

/** The text of the last reply a command gave in the web app. */
export function lastReply(interaction: { web: { replies: unknown[] } }): string {
  const last = interaction.web.replies.at(-1) as { content?: string } | undefined;
  return last?.content ?? "";
}

// ---- Sign-in codes ----

const codeHash = (userId: string, code: string) => sign(`code:${userId}:${code}`);

/** Finds the person by Discord username (or server nickname) and DMs them a 6-digit code. */
export async function startLogin(typed: string): Promise<{ userId: string; name: string } | { error: string }> {
  const q = typed.trim().replace(/^@/, "").toLowerCase();
  if (q.length < 2 || q.length > 32) return { error: "Enter your Discord username." };
  const found = await discord<Member[]>("GET", `/guilds/${guildId()}/members/search?query=${encodeURIComponent(q)}&limit=25`);
  const exact = found.filter((m) => !m.user.bot && [m.user.username, m.user.global_name, m.nick].some((n) => n?.toLowerCase() === q));
  const member = exact.find((m) => m.user.username.toLowerCase() === q) ?? (exact.length === 1 ? exact[0] : undefined);
  if (!member) {
    return {
      error: exact.length > 1
        ? "A few people go by that name. Enter your Discord username instead."
        : "We couldn't find that name in the NASORY Discord. Enter your Discord username.",
    };
  }
  const viewer = await viewerOf(member.user.id);
  if (!viewer || !canUseApp(viewer)) return { error: TESTING_MESSAGE };

  const [recent] = await sql`
    SELECT 1 FROM app_login_codes WHERE discord_user_id = ${viewer.id} AND sent_at > ${new Date(Date.now() - RESEND_SECONDS * 1000)}`;
  if (recent) return { userId: viewer.id, name: viewer.name }; // a code was just sent: don't DM again

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expires = new Date(Date.now() + CODE_MINUTES * 60_000);
  await sql`
    INSERT INTO app_login_codes (discord_user_id, code_hash, expires_at, attempts, sent_at)
    VALUES (${viewer.id}, ${codeHash(viewer.id, code)}, ${expires}, 0, now())
    ON CONFLICT (discord_user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, sent_at = now()`;
  const sent = await sendDirectMessage(viewer.id, {
    content: `**${code}** is your NASORY app code. It works for ${CODE_MINUTES} minutes.\n-# Didn't ask for it? Ignore this message.`,
  });
  if (!sent) {
    await sql`DELETE FROM app_login_codes WHERE discord_user_id = ${viewer.id}`;
    return { error: "NasorAI couldn't DM you. In Discord, open the NASORY server's Privacy Settings, allow direct messages, then try again." };
  }
  return { userId: viewer.id, name: viewer.name };
}

export async function finishLogin(userId: string, typed: string): Promise<{ viewer: Viewer } | { error: string }> {
  const code = typed.replace(/\D/g, "");
  const [row] = await sql<{ code_hash: string; expires_at: Date; attempts: number }[]>`
    SELECT code_hash, expires_at, attempts FROM app_login_codes WHERE discord_user_id = ${userId}`;
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return { error: "That code has expired. Send a new one." };
  if (row.attempts >= MAX_TRIES) return { error: "Too many tries. Send a new code." };
  await sql`UPDATE app_login_codes SET attempts = attempts + 1 WHERE discord_user_id = ${userId}`;
  if (code.length !== 6 || !same(row.code_hash, codeHash(userId, code))) return { error: "That code isn't right. Check NasorAI's DM." };
  await sql`DELETE FROM app_login_codes WHERE discord_user_id = ${userId}`;
  const viewer = await viewerOf(userId);
  if (!viewer || !canUseApp(viewer)) return { error: TESTING_MESSAGE };
  return { viewer };
}
