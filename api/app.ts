import { confirmMatch, mayRunGame, newGame, searchOpenings } from "../lib/commands.js";
import { sql, type Match } from "../lib/db.js";
import { botLog } from "../lib/discord.js";
import { payoutText, payoutsCommand, payoutsUrl, hostAccountOf, hostReady } from "../lib/payouts.js";
import { POLL_MIN_PLAYERS, startPoll, vote } from "../lib/polls.js";
import { cancellationFeeCents, feesFor, LEAVE_CUTOFF_HOURS, priceFor } from "../lib/pricing.js";
import { tooFast } from "../lib/ratelimit.js";
import { autofillLink, BOOKER_INSTALL_URL, BOOKER_VERSION, reserve } from "../lib/reserve.js";
import { cancelGame, cancelPreview, claim, HOLD_MINUTES, leave, leaveConfirmed, MAX_PARTY, pay } from "../lib/roster.js";
import { hostCanReceive, stripeEnabled, stripeTestMode } from "../lib/stripe.js";
import { addDays, torontoToday } from "../lib/time.js";
import { bookingLink, dimensions, type Format, FORMATS, LINK_ONLY_VENUES, venueFor, VENUES } from "../lib/venues.js";
import {
  asInteraction, canUseApp, channelNames, clearedCookie, finishLogin, lastReply, sessionCookie, sessionUser, startLogin, TESTING_MESSAGE, viewerOf, type Viewer,
} from "../lib/app.js";

// The web app's API (public/app). Reads are GET, actions are POST with JSON and an X-NASORY header.
// Every action goes through the same code as the Discord command, so both stay in step.

export function GET(request: Request) {
  return handle(request);
}
export function POST(request: Request) {
  return handle(request);
}

class Problem extends Error {}
function no(message: string): never {
  throw new Problem(message);
}
type Body = Record<string, unknown>;
type Route = (viewer: Viewer, body: Body) => Promise<object>;

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const action = url.searchParams.get("a") ?? "";
  const isPost = request.method === "POST";
  if (isPost && request.headers.get("x-nasory") !== "1") return reply({ error: "Bad request." }, 400);
  const body: Body = isPost ? ((await request.json().catch(() => ({}))) as Body) : Object.fromEntries(url.searchParams);

  try {
    if (isPost && action === "login-start") {
      if (await tooFast(`login:${String(body.name ?? "").slice(0, 24)}`)) return reply({ error: "Slow down a little. Try again in a few seconds." }, 429);
      return reply(await startLogin(String(body.name ?? "")));
    }
    if (isPost && action === "login-verify") {
      const userId = String(body.userId ?? "");
      if (!/^\d{5,25}$/.test(userId)) return reply({ error: "Send a new code." }, 400);
      if (await tooFast(userId)) return reply({ error: "Slow down a little. Try again in a few seconds." }, 429);
      const result = await finishLogin(userId, String(body.code ?? ""));
      if ("error" in result) return reply(result, 400);
      return reply({ ok: true }, 200, sessionCookie(userId));
    }
    if (isPost && action === "logout") return reply({ ok: true }, 200, clearedCookie());

    const userId = sessionUser(request);
    if (!userId) return reply({ error: "Sign in first.", signIn: true }, 401);
    const viewer = await viewerOf(userId);
    if (!viewer) return reply({ error: "You're not in the NASORY Discord any more.", signIn: true }, 401, clearedCookie());
    if (!canUseApp(viewer)) return reply({ error: TESTING_MESSAGE, signIn: true }, 403, clearedCookie());

    const route = (isPost ? POSTS : GETS)[action];
    if (!route) return reply({ error: "Not found." }, 404);
    if (isPost && (await tooFast(userId))) return reply({ error: "Slow down a little. Try again in a few seconds." }, 429);
    return reply(await route(viewer, body));
  } catch (err) {
    if (err instanceof Problem) return reply({ error: err.message }, 400);
    console.error(err);
    await botLog(`⚠️ App ${action} failed: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
    return reply({ error: "Something went wrong. Please try again in a minute." }, 500);
  }
}

function reply(body: object, status = 200, cookie?: string): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(JSON.stringify(body), { status, headers });
}

// ---- Helpers ----

const int = (value: unknown, what = "number"): number => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : no(`That ${what} isn't right.`);
};
const player = (v: Viewer) => ({ id: v.id, name: v.name });
const ok = (text: string) => text.startsWith("✅");

/** Toronto date and minute-of-day of an instant. */
function torontoParts(date: Date) {
  const ymd = torontoToday(date);
  const [h, m] = date.toLocaleTimeString("en-GB", { timeZone: "America/Toronto", hour12: false }).split(":").map(Number);
  return { ymd, minute: (h % 24) * 60 + m };
}

type GameRow = Match & {
  game_format: string | null;
  paid: number;
  holding: number;
  waitlist: number;
  my_status: string | null;
  my_hold: Date | null;
  my_offered: Date | null;
  my_checkout: string | null;
  my_position: number | null;
  my_party: number | null;
};

const gameColumns = (userId: string) => sql`
  m.*,
  (SELECT coalesce(sum(r.party_size), 0) FROM registrations r WHERE r.match_id = m.match_id AND r.status = 'CONFIRMED')::int AS paid,
  (SELECT coalesce(sum(r.party_size), 0) FROM registrations r WHERE r.match_id = m.match_id AND r.status = 'PENDING' AND r.hold_expires_at > now())::int AS holding,
  (SELECT coalesce(sum(r.party_size), 0) FROM registrations r WHERE r.match_id = m.match_id AND r.status = 'WAITLIST')::int AS waitlist,
  me.status AS my_status, me.hold_expires_at AS my_hold, me.offered_at AS my_offered, me.checkout_url AS my_checkout, me.party_size AS my_party,
  CASE WHEN me.status = 'WAITLIST' THEN (SELECT count(*) FROM registrations w WHERE w.match_id = m.match_id
    AND w.status = 'WAITLIST' AND w.created_at <= me.created_at)::int END AS my_position
  FROM matches m LEFT JOIN registrations me ON me.match_id = m.match_id AND me.discord_user_id = ${userId}`;

function gameJson(g: GameRow, viewer: Viewer) {
  const holdLive = g.my_status === "PENDING" && g.my_hold && new Date(g.my_hold).getTime() > Date.now();
  const status = g.my_status === "PENDING" && !holdLive ? null : g.my_status === "CANCELLED" ? null : g.my_status;
  return {
    id: g.match_id,
    venue: g.facility_name,
    field: g.court_name,
    kickoff: new Date(g.kickoff_time).toISOString(),
    minutes: g.duration_minutes,
    priceCents: g.checkout_price_cents,
    max: g.max_players,
    paid: g.paid,
    holding: g.holding,
    waitlist: g.waitlist,
    status: g.status,
    cancelReason: g.cancel_reason,
    format: g.game_format,
    address: VENUES.find((v) => v.name === g.facility_name)?.address ?? null,
    mine: g.created_by === viewer.id,
    // Fees are for hosts' eyes only, as in Discord.
    hostFeeCents: g.created_by === viewer.id || viewer.organizer ? feesFor(g.base_price_cents, g.checkout_price_cents).hostFeeCents : null,
    me: status
      ? { status, holdUntil: holdLive ? new Date(g.my_hold!).toISOString() : null, offered: !!g.my_offered, checkoutUrl: holdLive ? g.my_checkout : null, position: g.my_position, people: g.my_party ?? 1 }
      : null,
  };
}

async function gameFor(viewer: Viewer, matchId: number) {
  const [row] = await sql<GameRow[]>`SELECT ${gameColumns(viewer.id)} WHERE m.match_id = ${matchId}`;
  if (!row || (row.status === "DRAFT" && !(viewer.organizer || row.created_by === viewer.id))) no("That game doesn't exist.");
  return gameJson(row, viewer);
}

interface PollRow {
  poll_id: number;
  game_day: string;
  ins: number;
  outs: number;
  mine: "IN" | "OUT" | null;
  names: string[] | null;
}
const pollColumns = (userId: string) => sql`
  p.poll_id, p.game_day::text AS game_day,
  count(v.*) FILTER (WHERE v.answer = 'IN')::int AS ins,
  count(v.*) FILTER (WHERE v.answer = 'OUT')::int AS outs,
  max(v.answer) FILTER (WHERE v.discord_user_id = ${userId}) AS mine,
  array_agg(v.discord_username ORDER BY v.voted_at) FILTER (WHERE v.answer = 'IN') AS names
  FROM polls p LEFT JOIN poll_votes v ON v.poll_id = p.poll_id`;
const pollJson = (p: PollRow) => ({ id: p.poll_id, day: p.game_day, ins: p.ins, outs: p.outs, mine: p.mine, names: p.names ?? [] });

async function draftDetails(matchId: number) {
  const [m] = await sql<(Match & { resource_ids: number[] | null })[]>`SELECT * FROM matches WHERE match_id = ${matchId}`;
  if (!m) no("That game doesn't exist.");
  const ids = (m.resource_ids ?? []).map(Number);
  const venue = venueFor(ids);
  const kickoff = new Date(m.kickoff_time);
  const { ymd, minute } = torontoParts(kickoff);
  const { stripeCents, hostFeeCents } = feesFor(m.base_price_cents, m.checkout_price_cents);
  return {
    id: m.match_id,
    status: m.status,
    venue: m.facility_name,
    field: m.court_name,
    kickoff: kickoff.toISOString(),
    minutes: m.duration_minutes,
    players: m.max_players,
    fieldCostCents: m.field_cost_cents,
    priceCents: m.checkout_price_cents,
    baseCents: m.base_price_cents,
    stripeCents,
    hostFeeCents,
    autofill: venue ? autofillLink({ resourceIds: ids, ymd, startMinute: minute, lengthMinutes: m.duration_minutes, players: m.max_players, matchId: m.match_id }) : null,
    bookLinks: venue ? ids.map((id) => ({ label: venue.quarters.find((q) => q.id === id)?.label ?? String(id), url: bookingLink(id) })) : [],
    bookerUrl: BOOKER_INSTALL_URL,
    bookerVersion: BOOKER_VERSION,
    needsPayouts: stripeEnabled() && !(await hostReady(m.created_by).catch(() => true)),
  };
}

async function mustRun(viewer: Viewer, matchId: number) {
  if (!viewer.host) no("Only hosts and organizers can do that.");
  if (!(await mayRunGame(asInteraction(viewer), matchId))) no(`Match #${matchId} isn't yours, so only an organizer can do that.`);
}

// ---- Reads ----

const GETS: Record<string, Route> = {
  async me(viewer) {
    const today = torontoToday();
    return {
      me: { id: viewer.id, name: viewer.name, avatarUrl: viewer.avatarUrl, organizer: viewer.organizer, host: viewer.host, player: viewer.player },
      channels: await channelNames([process.env.GAMES_CHANNEL_ID, process.env.COMMANDS_CHANNEL_ID, process.env.ORGANIZERS_CHANNEL_ID, process.env.BOT_LOGS_CHANNEL_ID]),
      payments: { live: stripeEnabled() && !stripeTestMode(), test: stripeTestMode(), mock: !stripeEnabled() },
      holdMinutes: HOLD_MINUTES,
      maxParty: MAX_PARTY,
      pollGoal: POLL_MIN_PLAYERS,
      leaveCutoffHours: LEAVE_CUTOFF_HOURS,
      today,
      firstDay: addDays(today, 1),
      lastDay: addDays(today, 30),
      formats: Object.keys(FORMATS),
      linkOnly: LINK_ONLY_VENUES,
    };
  },

  async home(viewer) {
    const games = await sql<GameRow[]>`
      SELECT ${gameColumns(viewer.id)}
      WHERE (m.status = 'OPEN' AND m.kickoff_time > now())
         OR (me.status IN ('CONFIRMED', 'PENDING', 'WAITLIST') AND m.status IN ('OPEN', 'LOCKED') AND m.kickoff_time > now() - interval '3 hours')
      ORDER BY m.kickoff_time LIMIT 60`;
    const polls = await sql<PollRow[]>`
      SELECT ${pollColumns(viewer.id)} WHERE p.status = 'OPEN' AND p.message_id IS NOT NULL GROUP BY p.poll_id ORDER BY p.game_day`;
    const hosting = viewer.host
      ? await sql<GameRow[]>`
          SELECT ${gameColumns(viewer.id)}
          WHERE m.status IN ('DRAFT', 'OPEN', 'LOCKED') AND m.kickoff_time > now() - interval '2 days'
            AND (${viewer.organizer} OR m.created_by = ${viewer.id})
          ORDER BY m.kickoff_time LIMIT 60`
      : [];
    return { games: games.map((g) => gameJson(g, viewer)), polls: polls.map(pollJson), hosting: hosting.map((g) => gameJson(g, viewer)) };
  },

  async game(viewer, body) {
    const id = int(body.id, "game");
    const game = await gameFor(viewer, id);
    const roster = await sql<{ discord_username: string; party_size: number }[]>`
      SELECT discord_username, party_size FROM registrations WHERE match_id = ${id} AND status = 'CONFIRMED' ORDER BY paid_at`;
    return { game, roster: roster.map((r) => r.discord_username), friends: roster.map((r) => r.party_size - 1) };
  },

  async openings(_viewer, body) {
    const format = String(body.format ?? "9v9");
    if (!(format in FORMATS)) no("Pick a format.");
    const length = Number(body.length ?? 60);
    if (![60, 90, 120].includes(length)) no("Pick a length.");
    const players = body.players ? int(body.players, "player count") : undefined;
    if (players && (players < 4 || players > 40)) no("Players must be between 4 and 40.");
    const search = await searchOpenings({
      format,
      length,
      players,
      after: String(body.after ?? "5pm"),
      where: String(body.where ?? "both"),
      from: body.from ? String(body.from) : undefined,
      to: body.to ? String(body.to) : undefined,
    });
    if ("error" in search) no(String(search.error));
    const s = search;
    const venues: Record<string, { address: string; size: string; outdoor: boolean; links: { label: string; url: string }[] }> = {};
    const days = s.dates.map((ymd) => ({
      ymd,
      slots: s.found
        .filter((f) => f.ymd === ymd)
        .slice(0, 250)
        .map(({ slot }) => {
          venues[slot.venue.name] ??= {
            address: slot.venue.address,
            size: `${dimensions(slot.venue, s.size)}${slot.venue.pitch.estimated ? " (est.)" : ""}`,
            outdoor: !!slot.venue.outdoor,
            links: slot.venue.links,
          };
          return {
            start: slot.start,
            end: slot.start + s.length,
            venue: slot.venue.name,
            label: slot.label,
            resourceIds: slot.resourceIds,
            totalCents: slot.cost.totalCents,
            perPlayerCents: priceFor(slot.cost.totalCents, s.players).checkoutCents,
            rate: slot.cost.rate,
          };
        }),
    }));
    return {
      format: s.format,
      size: s.size,
      length: s.length,
      players: s.players,
      where: s.where,
      total: s.found.length,
      days,
      venues,
      checkedAt: s.snapshot.oldestFetch.toISOString(),
      stale: s.snapshot.stale,
      linkOnly: s.where === "outdoor" ? [] : LINK_ONLY_VENUES,
    };
  },

  async draft(viewer, body) {
    const id = int(body.id, "game");
    await mustRun(viewer, id);
    return { draft: await draftDetails(id) };
  },

  async roster(viewer, body) {
    const id = int(body.id, "game");
    await mustRun(viewer, id);
    const [match] = await sql<Match[]>`SELECT * FROM matches WHERE match_id = ${id}`;
    if (!match) no("That game doesn't exist.");
    const regs = await sql<{ discord_user_id: string; discord_username: string; status: string; hold_expires_at: Date | null; offered_at: Date | null; party_size: number }[]>`
      SELECT discord_user_id, discord_username, status, hold_expires_at, offered_at, party_size FROM registrations
      WHERE match_id = ${id} ORDER BY coalesce(paid_at, created_at)`;
    const sums = await sql<{ discord_user_id: string; paid: number; refunded: number }[]>`
      SELECT discord_user_id,
             coalesce(sum(amount_cents) FILTER (WHERE kind = 'PAYMENT'), 0)::int AS paid,
             coalesce(sum(amount_cents) FILTER (WHERE kind = 'REFUND'), 0)::int AS refunded
      FROM payments WHERE match_id = ${id} GROUP BY discord_user_id`;
    const money = new Map(sums.map((s) => [s.discord_user_id, s]));
    const paid = regs.filter((r) => r.status === "CONFIRMED");
    const paidSpots = paid.reduce((n, r) => n + r.party_size, 0);
    const { hostFeeCents } = feesFor(match.base_price_cents, match.checkout_price_cents);
    const inCents = sums.reduce((n, s) => n + s.paid, 0);
    const outCents = sums.reduce((n, s) => n + s.refunded, 0);
    return {
      game: await gameFor(viewer, id),
      paid: paid.map((r) => ({ name: r.discord_username, friends: r.party_size - 1, paidCents: money.get(r.discord_user_id)?.paid ?? 0, refundedCents: money.get(r.discord_user_id)?.refunded ?? 0 })),
      holding: regs.filter((r) => r.status === "PENDING").map((r) => ({ name: r.discord_username, friends: r.party_size - 1, until: r.hold_expires_at, offered: !!r.offered_at })),
      waitlist: regs.filter((r) => r.status === "WAITLIST").map((r) => ({ name: r.discord_username, friends: r.party_size - 1 })),
      left: regs
        .filter((r) => r.status === "CANCELLED" && money.get(r.discord_user_id)?.paid)
        .map((r) => ({ name: r.discord_username, refundedCents: money.get(r.discord_user_id)?.refunded ?? 0 })),
      totals: { inCents, outCents, fieldCostCents: match.field_cost_cents, hostFeeCents, hostFeeTotalCents: hostFeeCents * paidSpots, paidSpots },
      payout: await payoutText(id, match.created_by, new Date(match.kickoff_time), paidSpots, viewer.id),
      hostId: match.created_by,
    };
  },

  async payouts(viewer) {
    if (!viewer.host) no("Only hosts get payouts. Ask an organizer if you want to host games.");
    if (!stripeEnabled()) return { enabled: false };
    const account = await hostAccountOf(viewer.id);
    const ready = account ? await hostCanReceive(account) : false;
    return { enabled: true, test: stripeTestMode(), hasAccount: !!account, ready, link: account ? payoutsUrl(viewer.id) : null };
  },
};

// ---- Actions ----

const POSTS: Record<string, Route> = {
  async join(viewer, body) {
    const id = int(body.id, "game");
    if (!viewer.player) no("Agree to the rules in Discord first.");
    const people = body.people === undefined ? undefined : int(body.people, "number of people");
    if (people !== undefined && people > MAX_PARTY) no(`You can bring up to ${MAX_PARTY - 1} friends.`);
    const result = await claim(id, player(viewer), people);
    return { message: result.content, game: await gameFor(viewer, id) };
  },

  /** Only used when card payments are off: records a test payment. */
  async pay(viewer, body) {
    const id = int(body.id, "game");
    const result = await pay(id, player(viewer));
    return { message: result.content, game: await gameFor(viewer, id) };
  },

  async leave(viewer, body) {
    const id = int(body.id, "game");
    const game = await gameFor(viewer, id);
    if (game.me?.status === "CONFIRMED") {
      const [match] = await sql<Match[]>`SELECT * FROM matches WHERE match_id = ${id}`;
      if ((new Date(match.kickoff_time).getTime() - Date.now()) / 60_000 <= LEAVE_CUTOFF_HOURS * 60) {
        no(`Cancellations close ${LEAVE_CUTOFF_HOURS} hours before kickoff. Post in Discord to find a sub.`);
      }
      const [payment] = await sql<{ amount_cents: number }[]>`
        SELECT amount_cents FROM payments WHERE match_id = ${id} AND discord_user_id = ${viewer.id} AND kind = 'PAYMENT' ORDER BY id DESC LIMIT 1`;
      const paidCents = payment?.amount_cents ?? 0;
      const refundCents = Math.max(0, paidCents - cancellationFeeCents(paidCents));
      return { confirm: { paidCents, refundCents, feeCents: paidCents - refundCents }, game };
    }
    const result = await leave(id, player(viewer));
    return { message: result.content, game: await gameFor(viewer, id) };
  },

  async "leave-confirm"(viewer, body) {
    const id = int(body.id, "game");
    const result = await leaveConfirmed(id, player(viewer));
    return { message: result.content, game: await gameFor(viewer, id) };
  },

  async "poll-start"(viewer, body) {
    const day = String(body.day ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) no("Pick a day.");
    const command = asInteraction(viewer, { day });
    await startPoll(command);
    const message = lastReply(command);
    if (!ok(message)) no(message || "Couldn't start the poll.");
    return { message };
  },

  async "poll-vote"(viewer, body) {
    const id = int(body.id, "poll");
    if (!(await vote(asInteraction(viewer), id, body.answer === "OUT" ? "OUT" : "IN"))) no("This poll is closed.");
    const [poll] = await sql<PollRow[]>`SELECT ${pollColumns(viewer.id)} WHERE p.poll_id = ${id} GROUP BY p.poll_id`;
    return { poll: pollJson(poll) };
  },

  async reserve(viewer, body) {
    if (!viewer.host) no("Only hosts and organizers can reserve fields.");
    const ids = Array.isArray(body.resourceIds) ? body.resourceIds.map((x) => int(x, "field")) : no("Pick a field.");
    const ymd = String(body.ymd ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) no("Pick a day.");
    const startMinute = Number(body.startMinute);
    if (!Number.isInteger(startMinute) || startMinute < 0 || startMinute >= 24 * 60) no("Pick a time.");
    const format = String(body.format ?? "");
    const command = asInteraction(viewer);
    const matchId = await reserve(command, {
      resourceIds: ids,
      ymd,
      startMinute,
      lengthMinutes: int(body.lengthMinutes, "length"),
      format: format in FORMATS ? (format as Format) : undefined,
      players: body.players ? int(body.players, "player count") : undefined,
    });
    if (!matchId) no(lastReply(command) || "Couldn't reserve that field.");
    return { draft: await draftDetails(matchId) };
  },

  async confirm(viewer, body) {
    const id = int(body.id, "game");
    const command = asInteraction(viewer, { match: id });
    await confirmMatch(command);
    const message = lastReply(command);
    if (!ok(message)) no(message || "Couldn't post the game.");
    return { message };
  },

  async "cancel-preview"(viewer, body) {
    const id = int(body.id, "game");
    await mustRun(viewer, id);
    const preview = await cancelPreview(id);
    if (!preview) no(`There's no Match #${id}.`);
    const { match, paidPlayers, refundCents, others } = preview;
    if (match.status === "CANCELLED") no(`Match #${id} is already cancelled.`);
    if (match.status === "LOCKED" || new Date(match.kickoff_time).getTime() <= Date.now()) no(`Match #${id} has already started, so it can't be cancelled.`);
    return { paidPlayers, refundCents, others, posted: match.status === "OPEN" };
  },

  async cancel(viewer, body) {
    const id = int(body.id, "game");
    await mustRun(viewer, id);
    const reason = String(body.reason ?? "").trim().replace(/\s+/g, " ").slice(0, 80) || null;
    const message = await cancelGame(id, reason, viewer.id);
    if (!message.startsWith("❌ Match")) no(message);
    return { message };
  },

  async "payouts-setup"(viewer, body) {
    const command = asInteraction(viewer, { email: String(body.email ?? "").trim() });
    const { content } = await payoutsCommand(command);
    return { message: content, payouts: await GETS.payouts(viewer, {}) };
  },

  async newgame(viewer, body) {
    if (!viewer.host) no("Only hosts and organizers can create games.");
    const text = (k: string, max = 60) => String(body[k] ?? "").trim().slice(0, max);
    const cost = Number(body.fieldCost);
    if (!text("facility") || !text("court")) no("Enter the venue and field.");
    if (!(cost > 0 && cost < 10_000)) no("Enter what the field costs.");
    if (!body.maxPlayers) no("Enter how many players.");
    const command = asInteraction(viewer, {
      facility: text("facility"),
      court: text("court"),
      date: text("date", 10),
      time: text("time", 10),
      field_cost: cost,
      max_players: int(body.maxPlayers, "player count"),
      duration: body.duration ? int(body.duration, "length") : undefined,
    });
    const { content } = await newGame(command);
    if (!content.includes("Draft Match #")) no(content);
    return { message: content };
  },
};
