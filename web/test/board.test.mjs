import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { cardOf, detail, detailOf, handleBoard, list, ranking, settled } from "../api/_board.mjs";
import { resolveSide } from "../api/_jupiter.mjs";

// Three events as Jupiter sent them on 22 Nov 2026, with the rules cut short and most of the
// football match's three hundred side markets left out: a live La Liga match (result, spreads,
// totals, one goalscorer market), an NFL game and a league-winner question.
const sent = JSON.parse(readFileSync(new URL("./fixtures/board-events.json", import.meta.url), "utf8"));
const score = { eventId: "POLY-1346996", homeTeam: "FC Barcelona", awayTeam: "Villarreal CF", score: "0-2", period: "1H", elapsed: "13", live: true, ended: false };

/// Jupiter as the board reads it. `asked` records every path.
function jupiter({ events = [sent.match, sent.nfl, sent.question], scores = [score], fail = false } = {}) {
  const asked = [];
  const fetchImpl = async (url) => {
    const path = String(url).replace("https://api.jup.ag/prediction/v1", "");
    asked.push(path);
    const answer = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (fail) return answer({}, 429);
    if (path.startsWith("/events/scores")) return answer({ data: scores });
    if (path.startsWith("/events/POLY-")) {
      const found = events.find((e) => path.startsWith(`/events/${e.eventId}`));
      return found ? answer(found) : answer({}, 404);
    }
    if (path.startsWith("/events?")) {
      const query = new URLSearchParams(path.slice("/events?".length));
      const from = Number(query.get("start")), to = Number(query.get("end"));
      return answer({ data: events.slice(from, to), pagination: { start: from, end: to, hasNext: events.length > to } });
    }
    return answer({}, 404);
  };
  return { fetchImpl, asked };
}

test("a match is a card with both teams, the result as buttons in home, draw, away order, and the score", () => {
  const card = cardOf(sent.match, sent.match.markets, score);
  assert.deepEqual([card.id, card.title, card.kind, card.sport, card.league, card.leagueName, card.live], ["1346996", "FC Barcelona vs. Villarreal CF", "game", "soccer", "lal", "La Liga", true]);
  assert.deepEqual(card.teams.map((t) => [t.short, t.color]), [["BAR", "#144e8c"], ["VIL", "#cdbb47"]]);
  assert.deepEqual(card.options.map((o) => [o.label, o.price, o.market, o.side]), [["BAR", 0.5, "6895883", 0], ["Draw", 0.2, "6895884", 0], ["VIL", 0.32, "6895885", 0]]);
  assert.deepEqual(card.score, { text: "0-2", home: 0, away: 2, period: "1H", clock: "13", ended: false, live: true });
  assert.ok(card.teams[0].logo.startsWith("https://") && !card.teams[0].logo.includes(" "), "a logo's address is usable as sent");
  assert.equal(card.volume24h, 1458617);
});

test("every button is a bet the bets route can build: the market and side resolve on Jupiter's own event", () => {
  const event = detailOf(sent.match, score);
  const buttons = event.groups.flatMap((g) => (g.kind === "lines" ? g.lines.flatMap((l) => l.options) : g.options));
  assert.ok(buttons.length > 30);
  for (const option of buttons) {
    const side = resolveSide(sent.match, option.market, option.side);
    assert.ok(side, `${option.label} resolves`);
    assert.equal(side.buy, option.price, `${option.label} costs what Jupiter sells it for`);
    assert.equal(option.pair.length, 2);
  }
});

test("a game with two sides in one market offers each team, and the ticket can switch between them", () => {
  const card = cardOf(sent.nfl, sent.nfl.markets);
  assert.deepEqual(card.options.map((o) => [o.label, o.side]), [["BAL", 0], ["CAR", 1]]);
  assert.deepEqual(card.options[0].pair.map((p) => p.label), ["BAL", "CAR"]);
  assert.deepEqual(card.options[0].pair, card.options[1].pair);
  assert.equal(card.live, false);
});

test("a question is a card with its likeliest answers, each a Yes with its No", () => {
  const card = cardOf(sent.question, sent.question.markets);
  assert.equal(card.kind, "question");
  assert.deepEqual(card.teams, []);
  assert.deepEqual(card.options.map((o) => o.label), ["Barcelona", "Paris Saint-Germain", "Real Madrid"]);
  assert.deepEqual(card.options[0].pair.map((p) => p.label), ["Yes", "No"]);
  const event = detailOf(sent.question);
  assert.deepEqual(event.groups.map((g) => [g.id, g.kind, g.options.length]), [["answers", "answers", 8]]);
});

test("a match's page has the result, then spreads and totals as rulers that start on the line nearest even", () => {
  const event = detailOf(sent.match, score);
  assert.deepEqual(event.groups.map((g) => [g.id, g.kind]), [["result", "options"], ["spreads", "lines"], ["totals", "lines"]]);
  const [, spreads, totals] = event.groups;
  // A handicap is read from the home side: BAR -1.5 is the stop at -1.5, and BAR goes first.
  assert.deepEqual(spreads.lines.map((l) => l.value), [-5.5, -4.5, -3.5, -2.5, -1.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
  for (const line of spreads.lines) assert.match(line.options[0].label, /^BAR [+-]/);
  assert.deepEqual(spreads.lines.find((l) => l.value === -1.5).options.map((o) => o.label), ["BAR -1.5", "VIL +1.5"]);
  assert.deepEqual(totals.lines.map((l) => l.label), ["0.5", "1.5", "2.5", "3.5", "4.5", "5.5", "6.5", "7.5", "8.5"]);
  for (const line of totals.lines) assert.deepEqual(line.options.map((o) => o.label), [`O ${line.label}`, `U ${line.label}`]);
  // Thin lines ask far more than a dollar for the pair; the start is a traded one.
  for (const group of [spreads, totals]) {
    const start = group.lines[group.main];
    const sum = start.options[0].price + start.options[1].price;
    assert.ok(sum >= 0.9 && sum <= 1.15, `${group.id} starts on a traded line`);
  }
  assert.deepEqual(event.chart.map((c) => [c.label, c.color]), [["FC Barcelona", "#144e8c"], ["Draw", "#565a63"], ["Villarreal CF", "#cdbb47"]]);
  assert.ok(!JSON.stringify(event).includes("Goalscorer"), "player markets are not on the page");
});

test("an event with every side decided and no game on is left off the list", () => {
  const card = (live, ...prices) => ({ live, options: prices.map((price) => ({ price })) });
  assert.equal(settled(card(false, 0.999, 0.001)), true, "a finished match Jupiter hasn't paid out yet");
  assert.equal(settled(card(false, 0.98, 0.02, 0.001)), true);
  assert.equal(settled(card(false, 0.97, 0.03)), false, "three cents can still be bought");
  assert.equal(settled(card(true, 0.999, 0.001)), false, "a live game keeps its place: its spreads and totals may still be open");
});

test("a list is one request, plus one for the scores of what is live", async () => {
  const world = jupiter();
  const out = await list({ fetchImpl: world.fetchImpl, category: "sports" });
  assert.deepEqual(out.events.map((e) => e.id), ["1346996", "1301066", "659671"]);
  assert.equal(world.asked.length, 2);
  assert.match(world.asked[0], /^\/events\?category=sports&includeMarkets=true&start=0&end=20$/);
  assert.equal(world.asked[1], "/events/scores?eventIds=POLY-1346996");
  assert.equal(out.events[0].score.text, "0-2");
  assert.equal(out.next, null);
  assert.deepEqual(out.leagues.map((l) => l.id).sort(), ["lal", "nfl", "ucl"]);
});

test("games and props are told apart here, and a sport or a league is asked of Jupiter", async () => {
  const games = jupiter();
  assert.deepEqual((await list({ fetchImpl: games.fetchImpl, category: "sports", sport: "soccer", kind: "games" })).events.map((e) => e.id), ["1346996", "1301066"]);
  assert.match(games.asked[0], /tags=soccer/);
  const props = jupiter();
  assert.deepEqual((await list({ fetchImpl: props.fetchImpl, category: "sports", league: "ucl", kind: "props", live: true })).events.map((e) => e.id), ["659671"]);
  assert.match(props.asked[0], /subcategory=ucl/);
  assert.match(props.asked[0], /filter=live/);
  assert.ok(!props.asked[0].includes("tags="));
});

test("an event Jupiter doesn't have is not found, and Jupiter not answering is an error, never an empty board", async () => {
  assert.equal(await detail({ fetchImpl: jupiter().fetchImpl, id: "999" }), null);
  assert.equal(await detail({ fetchImpl: jupiter().fetchImpl, id: "not-a-number" }), null);
  await assert.rejects(list({ fetchImpl: jupiter({ fail: true }).fetchImpl, category: "sports" }));
  await assert.rejects(detail({ fetchImpl: jupiter({ fail: true }).fetchImpl, id: "1346996" }));
});

test("the categories are ranked by a day's trading, with a picture each", async () => {
  const out = await ranking({ fetchImpl: jupiter().fetchImpl });
  assert.equal(out.length, 11);
  assert.deepEqual(out.map((c) => c.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(out[0].image.startsWith("https://"));
  assert.ok(out[0].volume24h > 1_000_000);
});

test("the routes answer with the board, one event, and the ranking", async () => {
  const respond = async (query) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handleBoard({ method: "GET", query }, res, { fetchImpl: jupiter().fetchImpl, store: null });
    return res;
  };
  const board = await respond({ view: "board", category: "sports" });
  assert.equal(board.code, 200);
  assert.equal(board.body.events.length, 3);
  assert.equal((await respond({ view: "board-event", id: "1346996" })).body.event.groups.length, 3);
  assert.equal((await respond({ view: "board-event", id: "999" })).code, 404);
  assert.equal((await respond({ view: "board-event", id: "x" })).code, 400);
  assert.equal((await respond({ view: "board-top" })).body.categories.length, 11);
});
