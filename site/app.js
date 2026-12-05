// Wires the page to lib.js. All data comes from the Hedera testnet mirror node and a public Sepolia RPC.
import { TOPIC, PAIDBY, readTopic, readBooks, readMessage, checkReceipt, parseReceiptRef, hashscan, hbar, paymentChecks, paymentStatus, paymentPayer, OWN } from "./lib.js";

// The parent name the ENS examples use. Override with ?parent=other.eth if it moves.
const params = new URLSearchParams(location.search);
const ENS_PARENT = params.get("parent") || "paidby.eth";
const SEPOLIA_RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"];
const VIEM = "https://esm.sh/viem@2.58.10";

const $ = (s) => document.querySelector(s);

/** Tiny element builder: h("a", { href }, "text", child). */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

const acct = (a) => h("a", { href: hashscan.account(a), class: "id" }, a);
const tsDate = (ts) => new Date(Number(String(ts).split(".")[0]) * 1000);
const fmtTime = (d) => d.toISOString().replace("T", " ").slice(0, 16) + " UTC";

function stamp(verdict, small) {
  const v = ["verified", "rejected", "unverified"].includes(verdict) ? verdict : "other";
  return h("span", { class: `stamp stamp-${v}${small ? " stamp-sm" : ""}` }, verdict ?? "?");
}

function checksList(payment) {
  const ul = h("ul", { class: "checks" });
  for (const { id, status } of paymentChecks(payment)) {
    ul.append(h("li", { class: `chk chk-${status.replace(/\s+/g, "-")}`, title: `${id}: ${status}` }, h("b", {}, id), " ", status));
  }
  return ul;
}

// paidWith is the x402 payment for the check itself. It settles after the answer is sent, so we look it up.
const payCache = new Map();
const payerCache = new Map();
function payerView(paymentId, subject) {
  const slot = h("span", {});
  const key = `${paymentId}/${subject}`;
  if (!payerCache.has(key)) payerCache.set(key, paymentPayer(paymentId, subject).catch(() => null));
  payerCache.get(key).then((payer) => { if (payer) slot.replaceChildren(" from ", acct(payer)); });
  return slot;
}

function paidWithView(paidWith, fee) {
  const link = hashscan.tx(paidWith);
  const badge = h("span", { class: "chk chk-unknown" }, "checking");
  const el = h("span", {}, "Paid with ", link ? h("a", { href: link, class: "id" }, paidWith) : paidWith, " ", badge);
  const key = `${paidWith}/${fee}`;
  if (!payCache.has(key)) payCache.set(key, paymentStatus(paidWith, fee).catch(() => ({ status: "unknown" })));
  payCache.get(key).then(({ status }) => {
    badge.textContent = status;
    badge.className = `chk chk-${status === "paid" ? "pass" : status === "unknown" ? "unknown" : "fail"}`;
  });
  return el;
}

function receiptView(m, { compact, topic = TOPIC } = {}) {
  const r = m.json;
  const box = h("div", { class: "receipt" });
  box.append(h("div", { class: "r-top" },
    stamp(r.verdict, compact),
    h("div", { class: "r-who" },
      h("span", { class: "muted" }, "Subject "), acct(r.subject),
      h("br"),
      h("span", { class: "muted" }, fmtTime(new Date(r.at ?? tsDate(m.consensus)))),
    ),
  ));
  for (const p of r.payments ?? []) {
    const link = hashscan.tx(p.id);
    box.append(h("div", { class: "pay" },
      h("p", { class: "pay-id" }, "Payment ", link ? h("a", { href: link, class: "id" }, p.id) : p.id,
        payerView(p.id, r.subject)),
      checksList(p),
    ));
  }
  box.append(h("p", { class: "r-foot" },
    h("span", {}, "Signature ", h("span", { class: `chk chk-${r.signature}` }, r.signature)),
    h("span", {}, "Fee ", hbar(Number(r.fee)), " HBAR"),
    r.paidWith ? paidWithView(r.paidWith, r.fee) : h("span", {}, "Paid with: not recorded (receipts before #4)"),
    h("a", { href: hashscan.topic(topic, m.sequence) }, `${topic} #${m.sequence} on HashScan`),
  ));
  if (!compact) box.append(h("p", { class: "hash" }, h("span", { class: "muted" }, "reportSha256 "), h("code", {}, r.reportSha256)));
  if (m.writer !== PAIDBY) box.append(h("p", { class: "warn" }, `Written by ${m.writer}, not by PaidBy.`));
  return box;
}

// ---------- receipts feed ----------
let messages = [];

async function loadFeed() {
  const status = $("#feed-status");
  status.textContent = "Reading the mirror node...";
  try {
    messages = await readTopic(TOPIC);
  } catch (e) {
    status.textContent = `Could not read the mirror node: ${e.message}. Try Reload.`;
    $("#latest-body").replaceChildren(h("p", { class: "warn" }, "The mirror node did not answer. The receipts are still on HashScan: ", h("a", { href: hashscan.topic(TOPIC) }, "topic " + TOPIC)));
    return;
  }
  const receipts = messages.filter((m) => m.json?.kind === "paidby.receipt");
  const counts = receipts.reduce((c, m) => ((c[m.json.verdict] = (c[m.json.verdict] ?? 0) + 1), c), {});
  status.textContent = `${receipts.length} receipt${receipts.length === 1 ? "" : "s"} (` +
    (Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "none yet") +
    `), ${messages.length} messages in the topic. Read ${fmtTime(new Date())}.`;
  const selfOnly = receipts.length && receipts.every((m) => OWN.has(m.json.subject));
  const allRejected = receipts.length && receipts.every((m) => m.json.verdict === "rejected");
  $("#feed-context").textContent = !receipts.length ? "No receipts yet."
    : selfOnly && allRejected
      ? `All ${receipts.length} receipts so far are self-tests of PaidBy's own demo agent ${[...new Set(receipts.map((m) => m.json.subject))].join(", ")}, and all are rejected, which is the expected answer: it was paid from our own account.`
      : selfOnly ? `All ${receipts.length} receipts so far are self-tests of PaidBy's own accounts.`
        : `${receipts.filter((m) => !OWN.has(m.json.subject)).length} of ${receipts.length} receipts are for agents outside PaidBy.`;

  const feed = $("#feed");
  feed.replaceChildren();
  for (const m of [...messages].reverse()) {
    if (m.json?.kind === "paidby.receipt") feed.append(h("li", { value: m.sequence }, receiptView(m)));
    else if (m.json?.kind === "paidby.books") {
      const b = m.json;
      feed.append(h("li", { value: m.sequence, class: "books-msg" },
        h("p", {}, h("b", {}, "netOutside" in b ? "Books posted. " : "Books posted (older format). "), `Outside income ${hbar(b.incomeOutside)} HBAR, own ${hbar(b.incomeOwn)} HBAR, HCS costs ${hbar(b.costHcs)} HBAR, ${b.transactions} transactions. `,
          h("a", { href: hashscan.topic(TOPIC, m.sequence) }, `#${m.sequence} on HashScan`))));
    } else {
      feed.append(h("li", { value: m.sequence }, h("p", { class: "muted" }, `#${m.sequence}: a message PaidBy does not recognise (${m.text.slice(0, 80)})`)));
    }
  }
  if (!messages.length) feed.append(h("li", {}, h("p", { class: "muted" }, "No messages yet.")));

  const last = receipts.at(-1);
  $("#latest-body").replaceChildren(last ? receiptView(last, { compact: true }) : h("p", { class: "muted" }, "No receipts yet."));
  renderPostedBooks();
  renderEnsExamples(receipts);
}

// ---------- books ----------
let liveBooks = null;

function renderPostedBooks() {
  const posted = [...messages].reverse().find((m) => m.json?.kind === "paidby.books");
  const box = $("#posted");
  if (!posted) { box.replaceChildren(h("p", { class: "muted" }, "No books message on HCS yet.")); return; }
  const b = posted.json;
  const diff = liveBooks ? liveBooks.transactions - b.transactions : null;
  const old = !("netOutside" in b);
  box.replaceChildren(
    h("p", { class: "posted-head" }, old ? "Last books written to HCS (older snapshot)" : "Last books written to HCS"),
    old ? h("p", { class: "muted small" }, "Written before the books gained incomeOther and netOutside. It still has profitOutside, which counted only HCS costs.") : "",
    h("dl", { class: "mini" },
      h("dt", {}, "Outside income"), h("dd", {}, hbar(b.incomeOutside), " HBAR"),
      h("dt", {}, "From own accounts"), h("dd", {}, hbar(b.incomeOwn), " HBAR"),
      h("dt", {}, "HCS costs"), h("dd", {}, hbar(b.costHcs), " HBAR"),
      h("dt", {}, "Other costs"), h("dd", {}, hbar(b.costOther), " HBAR"),
      old ? [h("dt", {}, "profitOutside (old)"), h("dd", {}, hbar(b.profitOutside), " HBAR")]
        : [h("dt", {}, "Other income"), h("dd", {}, hbar(b.incomeOther), " HBAR"), h("dt", {}, "Net from outside"), h("dd", {}, hbar(b.netOutside), " HBAR")],
      h("dt", {}, "Transactions"), h("dd", {}, b.transactions),
    ),
    h("p", { class: "muted small" }, `Covers the ledger up to ${fmtTime(tsDate(b.to))}. `,
      diff ? `The live count has ${diff} more transaction${diff === 1 ? "" : "s"} since then, mostly the receipts written after it.` : "",
      " ", h("a", { href: hashscan.topic(TOPIC, posted.sequence) }, `#${posted.sequence} on HashScan`)),
  );
}

async function loadBooks() {
  const box = $("#ledger");
  try {
    const { books: b, rows } = await readBooks();
    liveBooks = b;
    $("#honest-num").textContent = `${hbar(b.incomeOutside)} HBAR from ${b.outsidePayers.length} outside payer${b.outsidePayers.length === 1 ? "" : "s"}`;
    const parts = [`${hbar(b.incomeOwn)} HBAR came from our own test accounts`];
    if (b.incomeOther > 0) parts.push(`${hbar(b.incomeOther)} HBAR had no ordinary sender (network rewards)`);
    parts.push(`${hbar(b.incomeOutside)} HBAR from outside payers`);
    $("#honest-note").textContent = `Of everything PaidBy has received, ${parts.join(", ")}. The books below use the same rule we apply to the agents we check.`;
    const line = (label, v, cls, note) => h("tr", { class: cls }, h("th", { scope: "row" }, label, note ? h("span", { class: "muted small" }, note) : null), h("td", { class: "num" }, v));
    box.replaceChildren(
      h("table", { class: "sheet" }, h("tbody", {},
        line("Income from outside payers", hbar(b.incomeOutside), b.incomeOutside ? "pos" : "zero"),
        line("Income from our own accounts", hbar(b.incomeOwn), "", " test payments, not revenue"),
        line("Other income", hbar(b.incomeOther), "", " no ordinary sender, e.g. rewards from 0.0.800"),
        line("HCS costs", `-${hbar(b.costHcs)}`, "", " topic and receipts"),
        line("Other costs", `-${hbar(b.costOther)}`, "", " transfers out and fees"),
        line("Net from outside payers", hbar(b.netOutside), b.netOutside < 0 ? "neg total" : "total", " outside income minus all costs"),
      )),
      h("p", { class: "muted small" }, `All amounts in HBAR, ${b.note}. ${b.transactions} transactions since the account was created (${fmtTime(tsDate(b.from))}).`,
        b.truncated ? " The ledger had more history than one read covers, so totals are partial." : "",
        b.outsidePayers.length ? [" Outside payers: ", ...b.outsidePayers.flatMap((p, i) => [i ? ", " : "", acct(p)])] : ""),
    );
    const tbody = $("#tx-table tbody");
    tbody.replaceChildren(...[...rows].reverse().map((r) => h("tr", {},
      h("td", {}, h("a", { href: hashscan.timestamp(r.consensus) }, fmtTime(tsDate(r.consensus)))),
      h("td", {}, r.name.toLowerCase()),
      h("td", {}, { outside: "outside income", own: "own money", otherIncome: "other income", hcs: "HCS cost", other: "other cost" }[r.kind],
        r.counterparty ? [" from ", acct(r.counterparty)] : ""),
      h("td", { class: "num" }, (r.net > 0 ? "+" : "") + hbar(r.net)),
    )));
    renderPostedBooks();
  } catch (e) {
    $("#honest-num").textContent = "could not read the ledger";
    $("#honest-note").textContent = "The mirror node did not answer, so the numbers are not shown. Try Reload.";
    box.replaceChildren(h("p", { class: "warn" }, `Could not read the ledger: ${e.message}.`));
  }
}

// ---------- check a report ----------
$("#check-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const out = $("#check-out");
  let report;
  try { report = JSON.parse($("#report").value); } catch {
    out.replaceChildren(h("p", { class: "bad" }, "This is not valid JSON. Paste the whole response body from POST /verify."));
    return;
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    out.replaceChildren(h("p", { class: "bad" }, "Expected a JSON object, the response body from POST /verify."));
    return;
  }
  out.replaceChildren(h("p", { class: "muted" }, "Reading the receipt from the mirror node..."));
  try {
    const r = await checkReceipt(report);
    const rows = [h("p", { class: r.ok ? "good" : "bad" }, r.ok
      ? "The report matches its receipt. PaidBy recorded exactly this answer."
      : `Does not match: ${r.problem}.`)];
    rows.push(h("p", { class: "hash" }, h("span", { class: "muted" }, "SHA-256 of your report "), h("code", {}, r.hash)));
    if (r.onChain) rows.push(h("p", { class: "hash" }, h("span", { class: "muted" }, "SHA-256 in the receipt "), h("code", {}, r.onChain.reportSha256)));
    if (r.onChain && report.verdict && r.onChain.verdict !== report.verdict) rows.push(h("p", { class: "bad" }, `The report says ${report.verdict}, the receipt says ${r.onChain.verdict}.`));
    if (r.message?.json?.kind === "paidby.receipt") rows.push(receiptView(r.message));
    out.replaceChildren(...rows);
  } catch (e) {
    out.replaceChildren(h("p", { class: "bad" }, `Could not read the mirror node: ${e.message}.`));
  }
});

// ---------- ENS ----------
function renderEnsExamples(receipts) {
  const subjects = [...new Set(receipts.map((m) => m.json.subject))];
  const box = $("#ens-examples");
  if (!subjects.length) { box.replaceChildren(); return; }
  box.replaceChildren("Names for subjects in the feed: ", ...subjects.flatMap((s, i) => {
    const name = `${s.split(".")[2]}.${ENS_PARENT}`;
    return [i ? ", " : "", h("a", { href: `?name=${encodeURIComponent(name)}${params.get("parent") ? `&parent=${encodeURIComponent(ENS_PARENT)}` : ""}#ens`, "data-name": name }, name)];
  }));
}

$("#ens-examples").addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-name]");
  if (!a) return;
  ev.preventDefault();
  $("#ens-name").value = a.dataset.name;
  history.replaceState(null, "", a.getAttribute("href"));
  resolveEns(a.dataset.name);
});

$("#ens-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const name = $("#ens-name").value.trim();
  if (!name) return;
  const q = new URLSearchParams(location.search);
  q.set("name", name);
  history.replaceState(null, "", `?${q}#ens`);
  resolveEns(name);
});

let viem = null;
async function loadViem() {
  if (viem) return viem;
  const [core, chains, ens] = await Promise.all([import(VIEM), import(`${VIEM}/chains`), import(`${VIEM}/ens`)]);
  const client = core.createPublicClient({
    chain: chains.sepolia,
    transport: core.fallback(SEPOLIA_RPCS.map((u) => core.http(u))),
  });
  viem = { client, normalize: ens.normalize };
  return viem;
}

const KEYS = ["hedera.account", "paidby.verdict", "paidby.receipt", "paidby.reportSha256", "paidby.checkedAt"];

async function resolveEns(rawName) {
  const out = $("#ens-out");
  out.replaceChildren(h("p", { class: "muted" }, `Resolving ${rawName} on Sepolia...`));
  let name;
  try {
    const { client, normalize } = await loadViem();
    name = normalize(rawName);
    const values = await Promise.all(KEYS.map((key) => client.getEnsText({ name, key }).catch(() => null)));
    const rec = Object.fromEntries(KEYS.map((k, i) => [k, values[i]]));
    const table = h("table", { class: "records" }, h("tbody", {}, ...KEYS.map((k) =>
      h("tr", {}, h("th", { scope: "row" }, h("code", {}, k)), h("td", {}, rec[k] ? h("code", {}, rec[k]) : h("span", { class: "muted" }, "not set"))))));
    const head = h("p", {}, h("a", { href: `https://sepolia.app.ens.domains/${name}` }, name), " on Sepolia");
    if (!KEYS.some((k) => rec[k])) {
      out.replaceChildren(head, h("p", { class: "muted" }, "Records not published yet for this name. Once they are, this lookup compares them with the receipt on HCS."), table);
      return;
    }
    const ref = parseReceiptRef(rec["paidby.receipt"]);
    if (!ref) {
      out.replaceChildren(head, table, h("p", { class: "bad" }, "paidby.receipt is missing or not in the form topic#sequence, so it cannot be checked against HCS."));
      return;
    }
    // Topic and writer are pinned in this page. A record naming another topic is not a PaidBy receipt, and the
    // message is never shown as one.
    if (ref.topic !== TOPIC) {
      out.replaceChildren(head, table, h("p", { class: "bad" }, `paidby.receipt points at topic ${ref.topic}. That is not a PaidBy receipt: PaidBy writes only to ${TOPIC}.`));
      return;
    }
    const m = await readMessage(ref.topic, ref.sequence);
    const checks = [];
    const add = (ok, text) => checks.push(h("li", { class: ok ? "good" : "bad" }, text));
    if (!m) add(false, `Receipt ${ref.topic}#${ref.sequence} is not on the mirror node.`);
    else {
      add(ref.topic === TOPIC, ref.topic === TOPIC ? `The receipt is in PaidBy's topic ${TOPIC}.` : `The receipt points at topic ${ref.topic}, not PaidBy's ${TOPIC}.`);
      add(m.writer === PAIDBY, m.writer === PAIDBY ? `Written by PaidBy (${PAIDBY}).` : `Written by ${m.writer}, not by PaidBy.`);
      const r = m.json ?? {};
      add(r.kind === "paidby.receipt", r.kind === "paidby.receipt" ? "It is a PaidBy receipt." : "The message is not a PaidBy receipt.");
      add(r.verdict === rec["paidby.verdict"], `Verdict: name says ${rec["paidby.verdict"] ?? "nothing"}, receipt says ${r.verdict ?? "nothing"}.`);
      add(r.reportSha256 && r.reportSha256 === rec["paidby.reportSha256"], r.reportSha256 === rec["paidby.reportSha256"] ? "Report hash matches the receipt." : "Report hash differs from the receipt.");
      add(r.subject && r.subject === rec["hedera.account"], `Account: name says ${rec["hedera.account"] ?? "nothing"}, receipt is about ${r.subject ?? "nobody"}.`);
      if (rec["paidby.checkedAt"]) add(rec["paidby.checkedAt"] === r.at, rec["paidby.checkedAt"] === r.at ? "Check time matches." : `Check time: name says ${rec["paidby.checkedAt"]}, receipt says ${r.at}.`);
    }
    const allOk = checks.every((li) => li.className === "good");
    out.replaceChildren(head,
      h("p", { class: allOk ? "good" : "bad" }, allOk ? "The name's records match PaidBy's receipt on HCS." : "The name's records do not fully match the receipt on HCS."),
      table, h("ul", { class: "verdicts" }, checks),
      m && m.writer === PAIDBY && m.json?.kind === "paidby.receipt" ? receiptView(m, { topic: ref.topic }) : "");
  } catch (e) {
    out.replaceChildren(h("p", { class: "bad" }, `Could not resolve ${name ?? rawName}: ${e.shortMessage ?? e.message}`));
  }
}

$("#refresh").addEventListener("click", () => { loadFeed(); loadBooks(); });

loadFeed();
loadBooks();
const initialName = params.get("name");
if (initialName) { $("#ens-name").value = initialName; resolveEns(initialName); }
$("#ens-name").placeholder = `11553308.${ENS_PARENT}`;
