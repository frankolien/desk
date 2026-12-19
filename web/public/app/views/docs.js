import { $, $$, APP_URL } from "../app.js";

// How to use Desk on the web: signing in, money in and out, perps, cover, predictions, keys
// and fees. Plain HTML, one section a card, with a list of sections that follows the reading.

const SECTIONS = [
  ["overview", "Overview", `
    <p>Desk trades every Solana perp and prediction market from one dollar balance. Perps run on <b>Jupiter Perps</b> and <b>Phoenix</b>, 100+ markets across crypto, US stocks, commodities and currencies. Predictions run on <b>Jupiter's prediction markets</b>: sports, crypto, politics, economics and the 5 and 15 minute Up or Down rounds.</p>
    <p>The web app and the <a href="${APP_URL}" target="_blank" rel="noopener">Desk iPhone app</a> are the same account. Your passkey is the key: there is no seed phrase, no wallet extension and no password.</p>`],
  ["start", "Getting started", `
    <ol>
      <li>Press <b>Sign in</b> at the top right.</li>
      <li>Choose <b>Create an account</b> to make a passkey, or <b>Sign in with your passkey</b> if you already use Desk on your iPhone. Face ID, Touch ID or your device's screen lock confirms it.</li>
      <li>Add dollars to your balance (see Deposit).</li>
      <li>Open <a href="/app/perps" data-link>Perps</a> or <a href="/app/predict" data-link>Predictions</a> and place a trade. You sign in with your passkey once; after that, trades and bets are one press each, with no passkey, on this browser.</li>
    </ol>
    <p>You can also watch any address without signing in: <b>Sign in</b> › <b>Watch an address</b>.</p>`],
  ["deposit", "Deposit", `
    <p>Your balance is USDC on your account's own Solana address, shown as dollars. Every trade spends it directly.</p>
    <ul>
      <li><b>USDC on Solana:</b> send it to your account's address, shown on your <a href="/app/portfolio" data-link>Portfolio</a>. It counts as soon as it lands.</li>
      <li><b>From another chain, or by bank transfer:</b> use <b>Add funds</b> in the Desk app. Money from other chains arrives as USDC on Solana; a bank transfer arrives the same way.</li>
    </ul>
    <p>You don't need SOL. Desk covers your first network fees, and when they run low it sets aside $1.50 of your balance as SOL for the next ones. It stays yours.</p>`],
  ["perps", "Trading perps", `
    <ul>
      <li><b>Long</b> profits if the price rises, <b>Short</b> if it falls. Pick a side, the margin you put in, and the leverage.</li>
      <li>Every market appears once, on the venue that trades it most. Open the market's name above the chart to search every market, filter by Crypto, Stocks, Commodities or FX, and star the ones you watch.</li>
      <li><b>Jupiter Perps</b> fills at the oracle price against a shared pool, so its page shows the pool instead of an order book. <b>Phoenix</b> is an order book; its page shows the book and the latest trades.</li>
      <li>Every position is isolated: it can only lose the margin you put into it. The ticket shows the estimated liquidation price before you trade.</li>
      <li>Your positions, on every venue, are under the chart. Close a Phoenix position from its market's Position tab; any position from its page in Portfolio.</li>
    </ul>
    <p>Higher leverage puts the liquidation price closer. Size carefully.</p>`],
  ["cover", "Cover", `
    <p>Cover protects a leveraged trade against liquidation. Turn it on in the ticket and Desk adds a bet on Jupiter's prediction markets that pays if the price touches a level just before your liquidation price, sized to pay your margin back. It is bought with the trade, in the same press.</p>
    <p>The ticket says what cover costs, what it pays and by when, before you trade. If the price never gets there, what you paid for cover is spent. Cover that would cost more than half of what it pays is marked not worth buying, and cover is only offered where Jupiter lists a price level for that asset.</p>`],
  ["predictions", "Predictions", `
    <ul>
      <li>Each answer has a price between 1¢ and 99¢, roughly its chance. A share pays <b>$1</b> if the answer is right when the market settles, and nothing if not.</li>
      <li>Open an event from the <a href="/app/predict" data-link>board</a>, pick an answer and Yes or No, and the amount. The ticket shows how many shares you get and what they pay.</li>
      <li><b>Up or Down</b> asks whether Bitcoin, Ethereum, Solana or XRP ends a 5 or 15 minute round higher than it started. Rounds settle on Chainlink's price, the same feed the page shows.</li>
      <li>The smallest bet is $5. Bets are built while the ticket is open, so a press only signs and sends.</li>
      <li>Winnings are collected into your balance for you while you're signed in; any left waiting have a Collect button in your positions.</li>
    </ul>`],
  ["withdraw", "Withdraw", `
    <p>Your dollars are USDC at your own Solana address, so they can be sent anywhere. Use <b>Send</b> in the Desk app to move them to any address, on Solana or another chain.</p>`],
  ["keys", "Keys and safety", `
    <ul>
      <li>Your passkey produces the key that signs your trades, on your device. In the browser it is kept on this device only, encrypted under a key the browser never lets anyone read out, so you aren't asked again. It is never sent anywhere. The web app and the iPhone app derive the same account.</li>
      <li>Desk's server builds transactions but holds no key, so it can't trade for you.</li>
      <li>Every transaction is checked twice: by the server before it's offered, and by your device before it's signed. Only the programs that trade needs may run, and it may only pay your own accounts.</li>
      <li>You stay signed in on a browser for 30 days. Lock or Sign out from the account menu at the top right forgets the keys there, and the next trade asks for your passkey again. In the iPhone app, sending money out always asks for Face ID.</li>
    </ul>`],
  ["fees", "Fees", `
    <ul>
      <li><b>Jupiter Perps:</b> 0.06% to open and to close, plus the pool's hourly borrow rate while open.</li>
      <li><b>Phoenix:</b> Phoenix's taker fee plus Desk's builder fee, both on the ticket and under it; funding is paid or received every hour.</li>
      <li><b>Predictions:</b> Jupiter's fee, included in the price on the ticket.</li>
    </ul>`],
];

export default function mount(el) {
  el.innerHTML = `<div class="docs view-wide">
    <header class="docs-head"><h1>Docs</h1><p>How to use Desk: signing in, money in and out, perps, cover and predictions.</p></header>
    <div class="docs-body">
      <nav class="docs-nav" aria-label="On this page"><span>On this page</span>${SECTIONS.map(([id, title]) => `<a href="#${id}" data-doc="${id}">${title}</a>`).join("")}</nav>
      <div class="docs-cards">${SECTIONS.map(([id, title, html]) => `<section class="docs-card" id="${id}"><h2>${title}</h2>${html}</section>`).join("")}
        <p class="docs-foot">Building on Desk? The <a href="/docs">API reference</a> lists every endpoint.</p>
      </div>
    </div>
  </div>`;
  const scroller = el.closest(".view") ?? document.scrollingElement;
  const mark = () => {
    const top = scroller.getBoundingClientRect?.().top ?? 0;
    let on = SECTIONS[0][0];
    for (const [id] of SECTIONS) { const card = $(`#${id}`, el); if (card && card.getBoundingClientRect().top - top < 120) on = id; }
    $$("[data-doc]", el).forEach((a) => a.setAttribute("aria-current", String(a.dataset.doc === on)));
  };
  el.addEventListener("click", (event) => {
    const link = event.target.closest("[data-doc]");
    if (!link) return;
    event.preventDefault();
    $(`#${link.dataset.doc}`, el)?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  scroller.addEventListener("scroll", mark, { passive: true });
  mark();
  return () => scroller.removeEventListener("scroll", mark);
}
