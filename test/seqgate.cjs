"use strict";
/* Sequenced / gated project-plan regression tests (Node).
 *
 * Covers the findings of the seq-gate audit — the bugs that only show up once a project plan has
 * MORE THAN ONE phase, which is why the single-phase parity matrix never caught them:
 *
 *   H1  consumeInv ignored the Bits that Frames/Wire burn pre-produced, so phase 2 re-netted
 *       against Bits stock phase 1 had already spent.
 *   H2  a project fully covered by inventory reported "blocked" and, costing Infinity, sorted LAST.
 *   M1  a "set & forget" phase's overshoot was thrown away instead of carried to the next phase.
 *   M2  static ranking used an LP that models stock drawdown the static phases never perform.
 *   M3  a Gel-blocked phase reported feasible:true and ranked by its (cheap) leftovers.
 *   M4  the Gel note was derived from phase 1's plan only — silent when phase 2 forges the Gel.
 *   M5  the order header claimed "all projects together" whenever only one project was left,
 *       regardless of what the Shopping-list toggle actually said.
 *   L1  static + unlock waves divided the solve budget by 1, then ran a full solve per wave.
 *   L2  unlockLayers tested unlock materials against direct costs only, missing Gel -> Wire.
 *   L4  static mode gave no signal that it ignores intermediate stock the user is holding.
 *   H3  manual mode did not invalidate an in-flight async solve, whose late callback overwrote it.
 *
 * Bootstrap mirrors parity.cjs / staticmode.cjs: browser globals shimmed, performance.now() frozen
 * to 0 so the anytime solver runs to exhaustion (deterministic), small compression caps to keep that
 * cheap, and core/solver/results eval'd into one scope so the runner sees their top-level bindings.
 * results.js is included because several of these are render-layer fixes; it has no top-level DOM
 * access, so loading it is safe. events.js is NOT loadable (it wires the live DOM at import time),
 * so the two fixes that live there — the per-phase Gel note in stepPlanHtml (M4) and renderProgress
 * reading the cache instead of solving (M6) — are asserted here at the data level and verified in a
 * real browser instead.
 *
 * Usage: node test/seqgate.cjs
 */
const fs = require("fs");
const path = require("path");

globalThis.performance = { now: () => 0 };
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
// Element registry, so a test can read back what a renderer wrote into #results.
const _els = {};
globalThis.document = { getElementById: (id) => (_els[id] || (_els[id] = { id, innerHTML: "", textContent: "", hidden: true })) };
// renderProjectResults delegates the phase cards and the inline project controls to events.js.
// Stub them: these tests are about what results.js decides to render AROUND them.
globalThis.stepPlanHtml = () => "<!--steps-->";
globalThis.stepsProjControls = () => "";
globalThis.renderManual = (el) => { el.innerHTML = "MANUAL"; };

const coreSrc = fs.readFileSync(path.join(__dirname, "..", "js", "core.js"), "utf8");
const solverSrc = fs.readFileSync(path.join(__dirname, "..", "js", "solver.js"), "utf8");
const resultsSrc = fs.readFileSync(path.join(__dirname, "..", "js", "results.js"), "utf8");

const runner = `
(function(){
  // Six modest lines: enough parallelism for a Frames chain (5 distinct jobs) without making the
  // clock-frozen exhaustive search expensive.
  const LINES = [
    {max:4, spx:5.0, turbo:0},
    {max:4, spx:4.5, turbo:0},
    {max:4, spx:4.0, turbo:0},
    {max:2, spx:3.5, turbo:0},
    {max:2, spx:3.0, turbo:0},
    {max:2, spx:2.5, turbo:0},
  ];
  const GEL_BUDGET = 5e21;   // vespium/min — same figure parity.cjs uses

  // One-level project from a list of [item, qty] pairs.
  function P(id, name, costs, prio, catId){
    return {id, name, catId:catId||"", on:true, from:1, to:1, done:0, prio:(prio==null?null:prio),
      levels:[{costs:costs.map(c=>({item:c[0], qty:c[1]}))}]};
  }
  function build(projects, opt){
    const s = defaults(); s.dupe = 0; s.margin = 0; s.mode = "project";
    s.lines = JSON.parse(JSON.stringify(LINES));
    s.projects = projects;
    const inv = (opt && opt.inventory) || null;
    Object.assign(s, opt || {});
    if (inv) s.inventory = Object.assign({}, defaults().inventory, inv);
    normalize(s); syncManual(s); S = s;
    return s;
  }
  const run = (projects, opt) => { build(projects, opt); return optimize(); };

  const results = [];
  const record = (name, pass, detail) => results.push({name, pass, detail});
  const sum = (a) => a.reduce((x,y)=>x+y, 0);

  /* ---- H1: pre-produced Bits must be charged against carried inventory ----------------------
   * Two 1000-Frames projects, 4000 Bits on hand. Frames burn 8 Bits each outside the recipe graph,
   * so the pair needs 16000 Bits and the stock covers 4000 of them — ONCE. Phase 1 nets 4000, and
   * phase 2 must net the full 8000 because that stock is gone. The bug let phase 2 net 4000 again,
   * so the sequenced plan under-counted Bits by the entire inventory. The combined single phase
   * (which never calls consumeInv) is the ground truth to compare against. */
  {
    const seqRes = run([P("a","F1",[["Frames",1000]],1), P("b","F2",[["Frames",1000]],2)],
                       {inventory:{Bits:4000}});
    const perPhase = seqRes.phases.map(ph => (ph.net.Bits||0));
    const combined = run([P("a","F1",[["Frames",1000]]), P("b","F2",[["Frames",1000]])],
                         {inventory:{Bits:4000}, projectSeq:false, projectGate:false});
    const want = combined.phases[0].net.Bits || 0;
    record("H1: sequenced per-phase Bits demand sums to the combined-phase demand",
      seqRes.phases.length === 2 && Math.abs(sum(perPhase) - want) <= 1e-6 * Math.max(1, want),
      "perPhase=[" + perPhase.map(v=>v.toFixed(1)).join(", ") + "] sum=" + sum(perPhase).toFixed(1) +
      " combined=" + want.toFixed(1));
    record("H1: phase 2 cannot re-spend the Bits phase 1 already consumed",
      perPhase.length === 2 && perPhase[1] > perPhase[0] + 1e-6,
      "phase1=" + perPhase[0].toFixed(1) + " phase2=" + perPhase[1].toFixed(1) +
      " (the bug made them equal)");
  }

  /* ---- H2: a project inventory already covers is DONE, not blocked -------------------------
   * 100 Bricks wanted against 100k Bricks held: nothing left to craft. That has to read as a free,
   * instant, feasible phase that sorts FIRST — not a red "(blocked — see notes)" costing Infinity
   * and dragging the whole plan's feasible flag down with it. */
  {
    const r = run([P("a","BigGlass",[["Glass",500000]]), P("b","FreeBricks",[["Bricks",100]])],
                  {inventory:{Bricks:100000}});
    const free = r.phases.find(ph => ph.name === "FreeBricks");
    record("H2: an inventory-covered project sorts first, costs nothing, and is feasible",
      r.phases[0].name === "FreeBricks" && free.eta === 0 && free.feasible === true,
      "order=" + r.phases.map(p=>p.name).join(" -> ") + " eta=" + free.eta + " feasible=" + free.feasible);
    record("H2: it does not poison the plan-wide feasibility or the infeasible-items list",
      r.feasible === true && (r.infeasItems||[]).length === 0 && (r.unsat||[]).length === 0,
      "planFeasible=" + r.feasible + " infeas=" + JSON.stringify(r.infeasItems) +
      " unsat=" + JSON.stringify(r.unsat));
  }

  /* ---- M3: a Gel-blocked phase is blocked ---------------------------------------------------
   * No vespium income, so Wire (Gel in its chain) can't be made at all. The phase delivers nothing
   * for Wire, so it must report infeasible and sink to the back of its layer rather than ranking
   * cheap on whatever leftovers it could still craft. */
  {
    const r = run([P("a","WireProj",[["Wire",100]]), P("b","GlassProj",[["Glass",100]])], {});
    const wire = r.phases.find(ph => ph.name === "WireProj");
    record("M3: a phase with unsatisfiable (Gel-blocked) items is not feasible",
      wire.feasible === false && (wire.unsat||[]).indexOf("Wire") >= 0,
      "feasible=" + wire.feasible + " unsat=" + JSON.stringify(wire.unsat));
    record("M3: it sorts last, and the plan as a whole reports blocked",
      r.phases[r.phases.length-1].name === "WireProj" && r.feasible === false,
      "order=" + r.phases.map(p=>p.name).join(" -> ") + " planFeasible=" + r.feasible);
  }

  /* ---- M1: "set & forget" overshoot is carried to the next phase ---------------------------
   * A static phase runs until its slowest item is done, so the 50 Bricks it also owed finish long
   * before the 2000 Glass and that line keeps making Bricks to the end. Those spare Bricks are real
   * — the next project must start with them on hand and need correspondingly fewer. */
  {
    const r = run([P("a","P1",[["Glass",2000],["Bricks",50]],1), P("b","P2",[["Bricks",2000]],2)],
                  {projLineMode:"static"});
    const p2 = r.phases[1];
    const carried = (p2.invStart && p2.invStart.Bricks) || 0;
    record("M1: static surplus is credited into the next phase's starting stock",
      r.phases[0].name === "P1" && carried > 1e-6,
      "carriedBricks=" + carried.toFixed(1) + " p2NetBricks=" + (p2.net.Bricks||0).toFixed(1));
    record("M1: the carried surplus reduces what the next phase has to craft",
      Math.abs((p2.net.Bricks||0) - (2000 - carried)) <= 1e-6 * 2000,
      "netBricks=" + (p2.net.Bricks||0).toFixed(1) + " expected=" + (2000-carried).toFixed(1));
    // Split mode lands every item on the makespan, so there is no overshoot to carry — the credit
    // must be a no-op there (this is what keeps the parity golden byte-identical).
    const sp = run([P("a","P1",[["Glass",2000],["Bricks",50]],1), P("b","P2",[["Bricks",2000]],2)], {});
    const spCarried = (sp.phases[1].invStart && sp.phases[1].invStart.Bricks) || 0;
    record("M1: split mode has ~no overshoot, so the credit changes nothing there",
      spCarried <= 1e-6 * 2000,
      "splitCarriedBricks=" + spCarried);
  }

  /* ---- M2: static ranking must model the no-stock world the static phases solve -------------
   * 20k Plates against 400k Ingots held vs 7.5k Glass with no stock. The ranking LP is allowed to
   * drain that Ingot stock, which makes Plates look nearly free and jumps it ahead — but a static
   * phase never draws stock down, so it crafts every Ingot from scratch and is genuinely the more
   * expensive of the two. Ranking with the stock omitted puts them back in the true order. */
  {
    const r = run([P("a","Plates",[["Plates",20000]]), P("b","Glass",[["Glass",7500]])],
                  {projLineMode:"static", inventory:{Ingots:400000}});
    record("M2: static ranks by the no-drawdown makespan (cheapest project really goes first)",
      r.phases[0].name === "Glass",
      "order=" + r.phases.map(p=>p.name+"("+p.eta.toFixed(2)+"h)").join(" -> "));
    // Ground truth: solved on its own in static mode, Glass really is the shorter of the two.
    const solo = (proj) => run([proj], {projLineMode:"static", inventory:{Ingots:400000}}).eta;
    const gEta = solo(P("b","Glass",[["Glass",7500]])), pEta = solo(P("a","Plates",[["Plates",20000]]));
    record("M2: ...and that order matches the projects' actual standalone static makespans",
      gEta < pEta, "glassSolo=" + gEta.toFixed(2) + "h platesSolo=" + pEta.toFixed(2) + "h");
  }

  /* ---- M4: the Gel note belongs to the phase that forges the Gel ---------------------------
   * res.gelReserved is built from phases[0] only. Put the Gel-consuming project second and the
   * top-level note goes silent even though the plan forges plenty of Gel. The per-phase note the
   * step plan now carries is built from exactly this data (gelReservedFromPlan per phase). */
  {
    const r = run([P("a","GlassProj",[["Glass",100]],1), P("b","WireProj",[["Wire",100]],2)],
                  {gelVesp:GEL_BUDGET});
    const g0 = gelReservedFromPlan(r.phases[0].plan), g1 = gelReservedFromPlan(r.phases[1].plan);
    record("M4: only the Gel-forging phase reports Gel lines",
      r.phases[0].name === "GlassProj" && !g0 && !!g1 && g1.lines > 0,
      "phase1=" + (g0 ? g0.lines+" lines" : "none") + " phase2=" + (g1 ? g1.lines+" lines" : "none"));
    record("M4: the top-level (phase-1) note is empty here — which is why it moved per-phase",
      !r.gelReserved && gelReservedNote(r.gelReserved) === "" && gelReservedNote(g1).length > 0,
      "topLevel=" + JSON.stringify(r.gelReserved) + " phase2NoteLen=" + gelReservedNote(g1).length);
    // ...and results.js must not print the misleading top-level note in a sequenced plan.
    const el = document.getElementById("results"), stat = document.getElementById("solveStat");
    renderProjectResults(r, el, stat);
    record("M4: sequenced render suppresses the phase-1-only Gel note",
      el.innerHTML.indexOf("on Gel (compression auto-picked)") < 0,
      "htmlLen=" + el.innerHTML.length);
  }

  /* ---- M5: the order header must describe the user's SETTING ------------------------------
   * One project left means there is nothing to sequence, so res.sequenced goes false — correct for
   * every phase-shaped readout, but the header used to then claim "all projects together" while the
   * Shopping-list toggle still said one at a time. */
  {
    const r = run([P("a","Solo",[["Glass",100]])], {projectSeq:true});
    record("M5: settings survive onto the result even when only one project remains",
      r.sequenced === false && r.orderSeqSetting === true && projOrderMode(r) === "seq",
      "sequenced=" + r.sequenced + " orderSeqSetting=" + r.orderSeqSetting +
      " orderMode=" + projOrderMode(r));
    const el = document.getElementById("results"), stat = document.getElementById("solveStat");
    renderProjectResults(r, el, stat);
    record("M5: the rendered header says one project at a time",
      el.innerHTML.indexOf("one project at a time") >= 0 &&
      el.innerHTML.indexOf("all projects together") < 0,
      "headerSaysOneAtATime=" + (el.innerHTML.indexOf("one project at a time") >= 0));
    // The other three modes still word themselves correctly.
    const gateOff = run([P("a","A",[["Glass",100]]), P("b","B",[["Bricks",100]])],
                        {projectSeq:false, projectGate:false});
    record("M5: gating off still reads as one combined phase",
      projOrderMode(gateOff) === "single", "orderMode=" + projOrderMode(gateOff));
    const together = run([P("a","A",[["Glass",100]]), P("b","B",[["Bricks",100]])],
                         {projectSeq:false, projectGate:true});
    record("M5: unlock-free all-together plan reads as together",
      projOrderMode(together) === "together",
      "orderMode=" + projOrderMode(together) + " phases=" + together.phases.length);
  }

  /* ---- L2: unlock dependence is transitive through the recipe graph ------------------------
   * Wire Tower's costs list Wire, not Gel — but Wire is crafted FROM Gel, so it still can't start
   * before the Gel Refinery unlocks it. Testing the cost list alone left both on layer 0. */
  {
    build([P("g","GelRef",[["Concrete",10]],null,"gel-refinery"), P("w","WireUser",[["Wire",10]])], {});
    const layers = unlockLayers(projectDemand().perProject);
    record("L2: a project costing Wire lands AFTER the Gel Refinery that unlocks its Gel",
      layers.length === 2 && layers[0] === 0 && layers[1] === 1,
      "layers=" + JSON.stringify(layers) + " (the bug gave [0,0])");
    // A project with no path to the unlocked material stays independent.
    build([P("g","GelRef",[["Concrete",10]],null,"gel-refinery"), P("b","Bricks",[["Bricks",10]])], {});
    const flat = unlockLayers(projectDemand().perProject);
    record("L2: an unrelated project is not dragged behind the unlock",
      JSON.stringify(flat) === "[0,0]", "layers=" + JSON.stringify(flat));
  }

  /* ---- L1: the static phase budget is divided by the phases actually about to be solved ----
   * Gel Refinery -> Wire Tower (needs Gel) -> a Wire consumer is three unlock layers, so the waves
   * path runs three full solveCore calls. Dividing by 1 meant the user's max-solve-time bounded one
   * wave, and the whole plan took three times as long as they asked for. */
  {
    const waves = run([P("g","GelRef",[["Concrete",10]],null,"gel-refinery"),
                       P("w","WireTower",[["Gel",10]],null,"wire-tower"),
                       P("c","Consumer",[["Wire",10]])],
                      {projLineMode:"static", projectSeq:false, projectGate:true,
                       gelVesp:GEL_BUDGET, solveBudget:3000});
    record("L1: static + unlock waves splits the budget across the waves",
      waves.phases.length === 3 && getStaticPhaseBudget() === Math.floor(3000/3),
      "phases=" + waves.phases.length + " perPhaseBudget=" + getStaticPhaseBudget() +
      " (full=3000, bug left it at 3000)");
    // Sequencing is unchanged: one phase per project.
    run([P("a","A",[["Glass",100]]), P("b","B",[["Bricks",100]])],
        {projLineMode:"static", solveBudget:3000});
    record("L1: sequencing still divides by the project count",
      getStaticPhaseBudget() === Math.floor(3000/2), "perPhaseBudget=" + getStaticPhaseBudget());
    // Split mode never pays the per-phase solveCore cost, so it must stay unset (0 = full budget).
    run([P("a","A",[["Glass",100]]), P("b","B",[["Bricks",100]])], {solveBudget:3000});
    record("L1: split mode leaves the per-phase budget unset",
      getStaticPhaseBudget() === 0, "perPhaseBudget=" + getStaticPhaseBudget());
  }

  /* ---- L4: static mode says out loud that it ignores intermediate stock -------------------- */
  {
    const r = run([P("a","Plates",[["Plates",20000]])],
                  {projLineMode:"static", inventory:{Ingots:400000}});
    const el = document.getElementById("results"), stat = document.getElementById("solveStat");
    renderProjectResults(r, el, stat);
    const hasNotice = el.innerHTML.indexOf("won't draw your existing") >= 0;
    record("L4: static + held intermediate stock renders the ignore-stock notice",
      hasNotice && el.innerHTML.indexOf("Ingots") >= 0,
      "notice=" + hasNotice);
    record("L4: exactly one notice, not one per item",
      el.innerHTML.split("won't draw your existing").length - 1 === 1,
      "count=" + (el.innerHTML.split("won't draw your existing").length - 1));
    // Fastest mode DOES spend that stock, so it must stay quiet.
    const sp = run([P("a","Plates",[["Plates",20000]])], {inventory:{Ingots:400000}});
    renderProjectResults(sp, el, stat);
    record("L4: fastest mode does not show it (it really does draw the stock down)",
      el.innerHTML.indexOf("won't draw your existing") < 0, "shown=false");
  }

  /* ---- R1 (review follow-up): surplus Frames must be charged their pre-produced Bits --------
   * The M1 overshoot credit hands the next phase spare Frames a static line kept crafting after the
   * quota was met — but every one of those Frames burned 8 pre-produced Bits, and the draw only
   * charged the Bits for the DEMANDED units. Without the surplus debit, phase 2's invStart.Bits is
   * overstated by 8 × (surplus Frames) and phase 2 under-crafts Bits — H1 reintroduced sideways. */
  {
    const INV_BITS = 1e6;
    const r = run([P("f","Frames",[["Frames",60],["Concrete",50000]],1),
                   P("g","Glass",[["Glass",200]],2)],
                  {projLineMode:"static", inventory:{Bits:INV_BITS}, gelVesp:0});
    const ph = r.phases[0];
    const surplus = it => Math.max(0, ((ph.rate&&ph.rate[it])||0)*ph.eta - ((ph.net&&ph.net[it])||0));
    const expected = Math.max(0, INV_BITS
      - ((ph.demandSub&&ph.demandSub.Bits)||0)                                   // direct Bits cost (none here)
      - preprodBitsOf(ph.net)                                                    // Bits for the demanded Frames
      + surplus("Bits")                                                          // real spare Bits the lines crafted
      - preprodBitsOf({Frames:surplus("Frames"), Wire:surplus("Wire")}));        // Bits the SURPLUS Frames burned
    const got = (r.phases[1].invStart&&r.phases[1].invStart.Bits)||0;
    record("R1: phase 2's Bits on hand charges the surplus Frames' pre-produced Bits",
      Math.abs(got - expected) <= 1e-6*Math.max(1,expected) && surplus("Frames") > 1,
      "got=" + got.toFixed(2) + " expected=" + expected.toFixed(2) +
      " surplusFrames=" + surplus("Frames").toFixed(2));
  }

  /* ---- R2 (review follow-up): the ignore-stock notice must not fire on Bits the plan IS using.
   * Bits' effective direct demand includes the Frames fold-in, and projNetVec nets stock against it
   * in every mode. Holding fewer Bits than the fold-in means that stock is genuinely being spent;
   * the raw inv−sub test called it "unused" and told the player to switch modes for nothing. */
  {
    const r = run([P("f","Frames",[["Frames",60]])],
                  {projLineMode:"static", inventory:{Bits:200}, gelVesp:0});   // 200 < 8×60: all spent
    const el = document.getElementById("results"), stat = document.getElementById("solveStat");
    renderProjectResults(r, el, stat);
    record("R2: no false ignore-stock notice for Bits the fold-in already nets off",
      el.innerHTML.indexOf("won't draw your existing") < 0,
      "netBits=" + ((r.phases[0].net&&r.phases[0].net.Bits)||0));
  }

  /* ---- H3: manual mode invalidates an in-flight solve --------------------------------------
   * renderResults returns early for manual mode, but a solve kicked off by the PREVIOUS render is
   * still running; its callback innerHTML-overwrites #results and the Manual panel vanishes.
   * Bumping the request id is what makes the worker's late message get dropped. */
  {
    S = build([P("a","A",[["Glass",100]])], {});
    S.mode = "manual";
    const before = _solveReq;
    let lateFired = false;
    _solvePending = () => { lateFired = true; };
    const el = document.getElementById("results");
    el.innerHTML = "STALE";
    renderResults();
    record("H3: manual mode bumps the solve request id, invalidating the in-flight solve",
      _solveReq === before + 1, "before=" + before + " after=" + _solveReq);
    record("H3: ...drops the pending callback and paints the Manual panel",
      _solvePending === null && lateFired === false && el.innerHTML === "MANUAL",
      "pending=" + _solvePending + " lateFired=" + lateFired + " results=" + el.innerHTML);
  }

  __emit(JSON.stringify(results));
})();
`;

globalThis.__emit = (str) => {
  const results = JSON.parse(str);
  let fail = 0;
  for (const r of results) {
    console.log((r.pass ? "ok   " : "FAIL ") + r.name + "  [" + r.detail + "]");
    if (!r.pass) fail++;
  }
  console.log("\n" + (results.length - fail) + " ok, " + fail + " failed");
  process.exit(fail ? 1 : 0);
};

// Direct eval keeps core/solver/results' top-level const/let (S, optimize, _solveReq, ...) visible to
// the appended runner — the same trusted-local-source bootstrap parity.cjs and staticmode.cjs use.
// eslint-disable-next-line no-eval
eval(coreSrc + "\n;\n" + solverSrc + "\n;\n" + resultsSrc + "\n;\n" + runner);
