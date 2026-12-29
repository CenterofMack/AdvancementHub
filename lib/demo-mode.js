/* Hub Pledges Export
   Run by the flow "Hub - Pledges Sync" (nightly). It changes nothing in the workbook.
   It takes the pledges, payments and payment links the flow collected from RE, and uses this
   workbook's Income, HoH, Fundraiser and Staging tables to work out who each pledge belongs to
   and what needs checking. ALL PLEDGE RULES LIVE HERE.

   WHO A PLEDGE BELONGS TO (same order as the Attribution query)
     1 General Anonymous is a soft credit      -> General Anonymous
     2 the donor is a DAF / pass-through       -> the soft credit person's household
     3 the donor has an assigned fundraiser    -> the donor's household
     4 a soft credit person has one            -> that person's household
     5 otherwise                               -> the donor's household
   SUBTYPES: blank and "Verified Pledge" mean the same thing.
   BLANKS: pledges dated 1/1/2027 or later must have a subtype, and so must every payment applied to them.
           Older pledges, and payments on them (even ones made in 2027), can stay blank.
   FLAGS: see addFlag() below. */

interface LinkPayment { installment_id?: string; payment_gift_id?: string; amount_applied?: { value?: number } }
interface PledgeLink { pledge_id: string; failed?: boolean; payments?: LinkPayment[] }
interface Payload { updated?: string; pledgesCsv: string; paymentsCsv: string; links: PledgeLink[] }
interface OutPayment { id: string; giftId: string; date: string; type: string; subtype: string; applied: number; writeOff: boolean; mismatch: boolean }
interface OutGift { giftId: string; date: string; type: string; amount: number; fund: string; from: string }
interface OutFlag { code: string; text: string; ref: string; level: number }
interface OutPledge {
  id: string; giftId: string; date: string; type: string; subtype: string; kind: string; status: string;
  amount: number; balance: number; due: string; donorId: string; donorSys: string; donor: string; through: string;
  softCredits: string[]; funds: string[]; c4: boolean;
  household: string; householdName: string; householdSys: string; assigned: string;
  linksOk: boolean; payments: OutPayment[]; gifts: OutGift[]; flags: OutFlag[];
}
type Cell = string | number | boolean;

function main(workbook: ExcelScript.Workbook, pledgesJson: string): string {
  const data = JSON.parse(pledgesJson) as Payload;
  const DAF = ["Corporation / Donor Advised Fund", "Corporation / Pass-Through", "Foundation / Pass-Through"];
  const GENERAL_ANONYMOUS = "28545";
  const VERIFIED_START = "2027-01-01";   // pledges from this date on must have a subtype
  const today = (data.updated || new Date().toISOString()).slice(0, 10);

  // ---------- helpers ----------
  function txt(x: Cell | null | undefined): string {
    if (x === null || x === undefined) return "";
    const s = String(x).trim();
    return s.endsWith(".0") ? s.slice(0, -2) : s;
  }
  function num(x: Cell): number {
    if (typeof x === "number") return x;
    const t = String(x || "");
    const n = Number(t.replace(/[^0-9.\-]/g, ""));
    return isNaN(n) ? 0 : (/^\s*\(.*\)\s*$/.test(t) ? -Math.abs(n) : n);
  }
  function iso(x: Cell): string {
    if (x === "" || x === null || x === undefined) return "";
    if (typeof x === "number") return new Date(Math.round((x - 25569) * 86400000)).toISOString().slice(0, 10);
    const s = String(x).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : "";
  }
  function columns(table: string, names: string[]): string[][] | Cell[][] {
    const t = workbook.getTable(table);
    if (!t) throw new Error(`Table "${table}" not found in the workbook.`);
    const out: Cell[][] = [];
    for (const n of names) {
      const c = t.getColumnByName(n);
      if (!c) throw new Error(`Column "${n}" not found in the ${table} table.`);
      const rows = c.getRangeBetweenHeaderAndTotal().getValues() as Cell[][];
      out.push(rows.map(r => r[0]));
    }
    return out;
  }
  // CSV to rows; handles commas, quotes and line breaks inside quoted names
  function csv(text: string): string[][] {
    const rows: string[][] = []; let row: string[] = [], cell = "", q = false;
    const s = text.replace(/^\uFEFF/, "");
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
      else if (c !== "\r") cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(v => v.trim() !== ""));
  }
  function find(h: string[], re: RegExp, what: string, query: string): number {
    const i = h.findIndex(x => re.test(x));
    if (i < 0) throw new Error(`The ${query} query has no "${what}" column. It sent: ${h.join(" | ")}`);
    return i;
  }
  function findAll(h: string[], re: RegExp): number[] {
    const out: number[] = []; h.forEach((x, i) => { if (re.test(x)) out.push(i); }); return out;
  }
  // Verified (blank or Verified Pledge), Unverified, Projected (DAF), Conditional, or the subtype itself
  function kindOf(sub: string): string {
    const s = sub.trim().toLowerCase();
    if (s === "" || s.startsWith("verified")) return "Verified";
    if (s.startsWith("unverified")) return "Unverified";
    if (s.startsWith("projected") || s.startsWith("previously projected")) return "Projected";
    if (s.startsWith("conditional")) return "Conditional";
    return sub.trim();
  }
  const money = (n: number) => "$" + n.toFixed(2).replace(/\.00$/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  // ---------- people ----------
  const [hId, hHh, hName] = columns("HoH", ["Constituent ID", "HoH ID", "Name"]) as Cell[][];
  const hhOf = new Map<string, string>(), nameOf = new Map<string, string>();
  hId.forEach((x, i) => { hhOf.set(txt(x), txt(hHh[i])); nameOf.set(txt(x), txt(hName[i])); });
  const house = (id: string) => hhOf.get(id) || id;
  const [fId, fName] = columns("Fundraiser", ["Constituent ID", "Fundraiser"]) as Cell[][];
  const frOf = new Map<string, string>(); fId.forEach((x, i) => { if (txt(x)) frOf.set(txt(x), txt(fName[i])); });
  const [sId, sName, sFr, sSys] = columns("Staging", ["ID", "Name", "Solicitor", "System Record ID"]) as Cell[][];
  const staging = new Map<string, number>(); sId.forEach((x, i) => staging.set(txt(x), i));

  // ---------- payments from RE ----------
  const pay = csv(data.paymentsCsv), ph = pay[0].map(x => x.trim()), PQ = "Hub - Pledge Payments";
  const pSys = find(ph, /^(gift )?system record id$/i, "System Record ID", PQ), pGift = find(ph, /^gift id$/i, "Gift ID", PQ),
    pDate = find(ph, /^gift date$/i, "Gift Date", PQ), pType = find(ph, /^gift type$/i, "Gift Type", PQ),
    pSub = find(ph, /^gift subtype$/i, "Gift Subtype", PQ);
  const payOf = new Map<string, string[]>(); pay.slice(1).forEach(r => payOf.set(txt(r[pSys]), r));
  // Gifts RE now has as pledge payments. The workbook may still show them as one-time gifts until its next refresh.
  const nowPayment = new Set<string>();
  pay.slice(1).forEach(r => { if (/pledge|^pay-|pay-/i.test(txt(r[pType])) && txt(r[pGift])) nowPayment.add(txt(r[pGift])); });
  const linkOf = new Map<string, PledgeLink>(); (data.links || []).forEach(l => linkOf.set(txt(l.pledge_id), l));

  // ---------- gifts that aren't pledge payments (from Income) ----------
  const [iGift, iDate, iType, iAmt, iCons, iInd, iSc, iFund] = columns("Income",
    ["Gift ID", "Gift Date", "Gift Type", "Gift Amount", "Constituent ID", "Industry", "Soft Credit Recipient ID", "Fund Description"]) as Cell[][];
  interface Gift { giftId: string; date: string; type: string; amount: number; cons: string; daf: boolean; sc: string[]; funds: string[] }
  const gifts = new Map<string, Gift>(); let incomeThrough = "";
  for (let i = 0; i < iGift.length; i++) {
    const d = iso(iDate[i]); if (d > incomeThrough) incomeThrough = d;
    const type = txt(iType[i]);
    if (/pledge|^pay-|write off/i.test(type)) continue;
    const id = txt(iGift[i]); if (nowPayment.has(id)) continue;
    let g = gifts.get(id);
    if (!g) { g = { giftId: id, date: d, type: type, amount: num(iAmt[i]), cons: txt(iCons[i]), daf: DAF.indexOf(txt(iInd[i])) >= 0, sc: [], funds: [] }; gifts.set(id, g); }
    const s = txt(iSc[i]); if (s && g.sc.indexOf(s) < 0) g.sc.push(s);
    const f = txt(iFund[i]); if (f && g.funds.indexOf(f) < 0) g.funds.push(f);
  }
  // Everyone connected to a gift or pledge, as households. A DAF isn't counted as a person when someone is soft credited.
  function parties(cons: string, daf: boolean, sc: string[]): string[] {
    const ids = (daf && sc.length ? [] : [cons]).concat(sc).filter(x => x && x !== GENERAL_ANONYMOUS);
    const out: string[] = []; ids.forEach(x => { const h = house(x); if (h !== GENERAL_ANONYMOUS && out.indexOf(h) < 0) out.push(h); });
    return out;
  }
  const byHouse = new Map<string, Gift[]>();
  gifts.forEach(g => parties(g.cons, g.daf, g.sc).forEach(h => { const l = byHouse.get(h); if (l) l.push(g); else byHouse.set(h, [g]); }));

  // ---------- pledges ----------
  const P = csv(data.pledgesCsv), h = P[0].map(x => x.trim()), Q = "Hub - Pledges";
  const cSys = find(h, /^(gift )?system record id$/i, "System Record ID", Q), cGift = find(h, /^gift id$/i, "Gift ID", Q),
    cDate = find(h, /^gift date$/i, "Gift Date", Q), cType = find(h, /^gift type$/i, "Gift Type", Q),
    cSub = find(h, /^gift subtype$/i, "Gift Subtype", Q), cAmt = find(h, /^gift amount$/i, "Gift Amount", Q),
    cBal = find(h, /pledge balance$/i, "Pledge Balance", Q), cDue = find(h, /^last installment/i, "Last Installment/Payment Date Due", Q),
    cStat = find(h, /^gift status$/i, "Gift Status", Q), cCons = find(h, /^constituent id$/i, "Constituent ID", Q),
    cConsSys = find(h, /^constituent system record id$/i, "Constituent System Record ID", Q),
    cName = find(h, /^(constituent )?name$/i, "Name", Q), cInd = find(h, /industry$/i, "Industry", Q);
  if (P.length < 2) throw new Error("The Hub - Pledges query sent no pledges, so nothing was saved.");
  const cSc = findAll(h, /^soft credit.*recipient id$/i), cScName = findAll(h, /^soft credit.*recipient name$/i), cFund = findAll(h, /fund description$/i);

  const out: OutPledge[] = [];
  let paymentsNotFound = 0;
  P.slice(1).forEach(r => {
    const id = txt(r[cSys]), cons = txt(r[cCons]), daf = DAF.indexOf(txt(r[cInd])) >= 0;
    const sc = cSc.map(i => txt(r[i])).filter(x => x !== "");
    // names come from the HoH table first, so a Projections Name alias is used wherever there is one
    const scNames = cSc.map((c, i) => txt(r[c]) === "" ? "" : nameOf.get(txt(r[c])) || (cScName[i] !== undefined ? txt(r[cScName[i]]) : "")).filter(x => x !== "");
    const funds: string[] = []; cFund.forEach(i => { const f = txt(r[i]); if (f && funds.indexOf(f) < 0) funds.push(f); });

    // who it belongs to
    const managed = sc.filter(x => frOf.has(x));
    let hh = house(cons);
    if (sc.indexOf(GENERAL_ANONYMOUS) >= 0) hh = GENERAL_ANONYMOUS;
    else if (daf && sc.length) hh = house(sc[0]);
    else if (frOf.has(cons)) hh = house(cons);
    else if (managed.length) hh = house(managed[0]);
    const s = staging.get(hh);

    const link = linkOf.get(id), sub = txt(r[cSub]), kind = kindOf(sub);
    const payments: OutPayment[] = ((link && link.payments) || []).map(l => {
      const pid = txt(l.payment_gift_id), x = payOf.get(pid);
      if (!x) paymentsNotFound++;
      const psub = x ? txt(x[pSub]) : "", type = x ? txt(x[pType]) : "", wo = /write off/i.test(type);
      return { id: pid, giftId: x ? txt(x[pGift]) : "", date: x ? iso(x[pDate]) : "", type: type, subtype: psub,
        applied: l.amount_applied && l.amount_applied.value ? l.amount_applied.value : 0, writeOff: wo, mismatch: !!x && !wo && kindOf(psub) !== kind };
    }).sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

    out.push({
      id: id, giftId: txt(r[cGift]), date: iso(r[cDate]), type: txt(r[cType]), subtype: sub, kind: kind, status: txt(r[cStat]),
      amount: num(r[cAmt]), balance: num(r[cBal]), due: iso(r[cDue]), donorId: cons, donorSys: txt(r[cConsSys]),
      donor: nameOf.get(cons) || txt(r[cName]), through: daf ? txt(r[cName]) : "", softCredits: scNames, funds: funds,
      c4: funds.some(f => /^C4/i.test(f)), household: hh,
      householdName: (s !== undefined ? txt(sName[s]) : "") || nameOf.get(hh) || txt(r[cName]),
      householdSys: s !== undefined ? txt(sSys[s]) : "", assigned: (s !== undefined ? txt(sFr[s]) : "") || frOf.get(hh) || frOf.get(cons) || "",
      linksOk: !!link && !link.failed, payments: payments, gifts: [], flags: []
    });

    const p = out[out.length - 1];
    if (p.balance > 0) {
      const who = parties(cons, daf, sc); if (hh !== GENERAL_ANONYMOUS && who.indexOf(hh) < 0) who.push(hh);
      const seen: string[] = [];
      who.forEach(w => (byHouse.get(w) || []).forEach(g => {
        if (g.date < p.date || seen.indexOf(g.giftId) >= 0) return;
        seen.push(g.giftId);
        p.gifts.push({ giftId: g.giftId, date: g.date, type: g.type, amount: g.amount, fund: g.funds.join(", "), from: nameOf.get(g.cons) || "" });
      }));
      p.gifts.sort((a, b) => b.amount - a.amount);
    }
  });

  // ---------- flags (level 1 = can change a total, 2 = likely needs fixing, 3 = worth a look) ----------
  function addFlag(p: OutPledge, code: string, level: number, text: string, ref: string) { p.flags.push({ code: code, level: level, text: text, ref: ref }); }
  const label = (sub: string) => sub === "" ? "blank" : sub;
  const twins = new Map<string, string[]>();
  out.forEach(p => {
    const k = [p.donorId, p.date, p.amount, p.funds.slice().sort().join("|")].join("~");
    const l = twins.get(k); if (l) l.push(p.giftId); else twins.set(k, [p.giftId]);
  });
  out.forEach(p => {
    const needsSub = p.date >= VERIFIED_START;
    const once = (l: OutPayment[]) => l.filter((x, i) => l.findIndex(y => y.id === x.id) === i);   // a payment split across installments is one flag
    const paid = (x: OutPayment) => p.payments.filter(y => y.id === x.id).reduce((t, y) => t + y.applied, 0);
    // Blank payment on a 2027+ pledge: its own flag, instead of (not on top of) "doesn't match". x.type is empty if the payment wasn't found
    if (needsSub) once(p.payments.filter(x => x.type !== "" && !x.writeOff && x.subtype === "")).forEach(x =>
      addFlag(p, "paynosubtype", p.kind === "Projected" ? 1 : 2, `Payment ${x.giftId} for ${money(paid(x))} has no subtype. The pledge is ${label(p.subtype)}` + (p.kind === "Projected" ? " (Money In counts both)" : ""), x.giftId));
    once(p.payments.filter(x => x.mismatch && !(needsSub && x.subtype === ""))).forEach(x => {
      const daf = (p.kind === "Projected") !== (kindOf(x.subtype) === "Projected");
      addFlag(p, "subtype", daf ? 1 : 2, `Payment ${x.giftId} is ${label(x.subtype)}, but the pledge is ${label(p.subtype)}` +
        (daf ? (p.kind === "Projected" ? " (Money In counts both)" : " (Money In leaves the payment out)") : ""), x.giftId);
    });
    p.gifts.forEach(g => addFlag(p, "unapplied", 2, `${g.type} ${g.giftId} for ${money(g.amount)}${g.from && g.from !== p.donor ? " from " + g.from : ""} came in ${g.date === p.date ? "the same day" : "after the pledge"} and isn't applied to it`, g.giftId));
    if (p.balance > 0 && p.due && p.due < today) addFlag(p, "pastdue", 3, `Past due with ${money(p.balance)} still owed`, p.due);
    if (p.balance === 0 && /^active$/i.test(p.status)) addFlag(p, "activezero", 3, "Marked Active with nothing owed", "");
    if (cFund.length) {
      const t = twins.get([p.donorId, p.date, p.amount, p.funds.slice().sort().join("|")].join("~")) || [];
      if (t.length > 1) addFlag(p, "duplicate", 2, `Same donor, date, amount and fund as pledge ${t.filter(x => x !== p.giftId).join(", ")}`, t.filter(x => x !== p.giftId).join(","));
    }
    if (p.subtype === "" && p.date >= VERIFIED_START) addFlag(p, "nosubtype", 2, "No subtype. Pledges from 2027 on need one (Verified Pledge, Unverified Pledge, etc.)", "");
    p.flags.sort((a, b) => a.level - b.level);
  });

  return JSON.stringify({
    updated: data.updated || "", incomeThrough: incomeThrough, hasFunds: cFund.length > 0,
    lookupsFailed: out.filter(p => !p.linksOk).length, paymentsNotFound: paymentsNotFound, pledges: out
  });
}
