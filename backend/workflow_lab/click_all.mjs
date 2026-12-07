// Click-everything robot for the workflow lab. It opens each Jobify surface (the web Hub, the
// extension Hub, the popup, the side panel and the job card on a saved form), clicks every
// visible control, and records whether the page reacted and whether anything threw.
//
// "Reacted" means any of: the DOM changed, an input's value or checked state changed, the page
// sent a message (fetch, postMessage, chrome.runtime), opened a tab, navigated, opened a dialog,
// a file chooser or a download. Dialogs are always dismissed (confirm() answers Cancel), so
// "Delete?" prompts never delete. The lab's isolation (proxy, refused POSTs, dry run) still holds.
//
// Controls that only differ by which job they act on (40 "Prepare" buttons) count as one kind;
// the robot clicks the first two of each kind. Controls that appear after a click (menus,
// popovers, drawers) are clicked too, one level deep.

import { CDP, sleep } from "../form_bench/harness.mjs";

// Installed once per page load: a collector that walks open shadow roots, and probes that count
// anything the page does in reaction to a click.
const INSTALL = String.raw`
(() => {
  if (window.__lab) return true;
  const lab = (window.__lab = { mut: 0, msgs: 0, opens: 0, els: [] });
  const observe = (root) => {
    try {
      new MutationObserver((list) => {
        for (const m of list) {
          const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
          if (t && t.closest && t.closest("[data-lab-ignore]")) continue;
          lab.mut++;
        }
      }).observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {}
  };
  observe(document);
  const seenRoots = new WeakSet();
  lab.roots = () => {
    const roots = [document];
    for (let i = 0; i < roots.length; i++) {
      for (const el of roots[i].querySelectorAll("*")) {
        if (el.shadowRoot) {
          roots.push(el.shadowRoot);
          if (!seenRoots.has(el.shadowRoot)) { seenRoots.add(el.shadowRoot); observe(el.shadowRoot); }
        }
      }
    }
    return roots;
  };
  const wrap = (obj, key, counter) => {
    try {
      const orig = obj[key];
      if (typeof orig !== "function") return;
      obj[key] = function (...a) { lab[counter]++; return orig.apply(this, a); };
    } catch {}
  };
  wrap(window, "fetch", "msgs");
  wrap(window, "postMessage", "msgs");
  wrap(window, "open", "opens");
  try { if (window.chrome?.runtime?.sendMessage) wrap(chrome.runtime, "sendMessage", "msgs"); } catch {}
  try { if (window.chrome?.tabs?.create) wrap(chrome.tabs, "create", "opens"); } catch {}
  try { if (window.chrome?.tabs?.update) wrap(chrome.tabs, "update", "opens"); } catch {}
  try { if (navigator.clipboard?.writeText) wrap(navigator.clipboard, "writeText", "msgs"); } catch {}
  return true;
})()`;

// Lists visible, enabled controls. scope "jobify" keeps only controls inside Jobify's own job
// card (the form page's own fields belong to the employer).
const collect = (scope) => String.raw`
(() => {
  const lab = window.__lab;
  const SEL = "button, a[href], [role=button], [role=tab], [role=menuitem], [role=switch], [data-action], summary, input[type=checkbox], input[type=radio], label.opt, .fchip";
  const shown = (el) => {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    if (!el.getClientRects().length) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.pointerEvents !== "none" && Number(cs.opacity) > 0.05;
  };
  let roots = lab.roots();
  if (${JSON.stringify(scope)} === "jobify") roots = roots.filter((r) => r.host && r.host.id === "jobify-copilot-host");
  const seen = new Set();
  lab.els = [];
  const out = [];
  for (const root of roots) {
    for (const el of root.querySelectorAll(SEL)) {
      if (seen.has(el)) continue;
      seen.add(el);
      // Native file pickers and the form's own inputs inside labels are covered by their label.
      if (el.matches("input") && el.closest("label.opt")) continue;
      if (!shown(el)) continue;
      const data = Array.from(el.attributes).filter((a) => a.name.startsWith("data-") && !/^data-(id|app|job|key|index|lab)/.test(a.name)).map((a) => a.name).sort();
      const dataVals = Array.from(el.attributes).filter((a) => /^data-(action|view|tab|quick|toggle|chip|route|section|filter|mode|kind)/.test(a.name)).map((a) => a.name + "=" + a.value).sort();
      const href = el.getAttribute("href") || "";
      const label = (el.getAttribute("aria-label") || el.innerText || el.textContent || el.getAttribute("title") || el.value || el.name || "").replace(/\s+/g, " ").trim().slice(0, 70);
      // Kind: what the control does, ignoring which row it belongs to. Options in one list
      // (200 company checkboxes) are one kind.
      const optName = el.matches("label.opt") ? (el.querySelector("input")?.name || "opt") : "";
      const kind = optName ? "opt|" + optName : [el.tagName.toLowerCase(), el.getAttribute("role") || "", el.type || "", data.join(","), dataVals.join(","), href.startsWith("#") ? href.split("/").slice(0, 2).join("/") : href ? "link" : "", data.length || dataVals.length || href ? "" : label.replace(/\d+/g, "#")].join("|");
      lab.els.push(el);
      out.push({ i: lab.els.length - 1, kind, label, href, external: /^https?:/i.test(href) && !href.startsWith(location.origin), target: el.getAttribute("target") || "" });
    }
  }
  return out;
})()`;

const SNAPSHOT = String.raw`
(() => {
  const lab = window.__lab;
  const el = lab.els[__I__];
  return {
    mut: lab.mut, msgs: lab.msgs, opens: lab.opens, href: location.href,
    checked: el ? Boolean(el.checked) : null,
    preSelected: el ? Boolean(el.checked || el.querySelector?.("input:checked") || el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-current") === "page") : false,
    samePage: el ? Boolean(el.getAttribute("href") && el.getAttribute("href").startsWith("#") && (location.hash === el.getAttribute("href") || (location.hash || "#/") .startsWith(el.getAttribute("href").replace(/\/$/, "") + "/"))) : false,
    ariaPressed: el ? el.getAttribute("aria-pressed") : null,
    ariaExpanded: el ? el.getAttribute("aria-expanded") : null, open: el ? Boolean(el.open) : null,
    active: document.activeElement ? document.activeElement.tagName : "",
    // Scrolling counts (Settings' section menu scrolls); so does the browser's own
    // "Please fill out this field" bubble on a required field.
    scroll: [document.scrollingElement, ...document.querySelectorAll("main, .settings-body, dialog, .modal")].reduce((n, x) => n + (x ? Math.round(x.scrollTop) : 0), 0),
    invalidForm: el ? Boolean((el.type === "submit" || (el.tagName === "BUTTON" && !el.getAttribute("type"))) && el.form && !el.form.checkValidity()) : false
  };
})()`;

const DESTRUCTIVE = /\b(delete|remove|clear|reset|forget|disconnect|sign out|log ?out|archive|hide|pass|dismiss|discard|withdraw|stop|cancel)\b/i;
// Not clicked: reloading the extension restarts the service worker the robot drives.
const SKIP = [[/^reload extension$/i, "reloads the whole extension (would cut the robot's connection)"]];
const RUN_STARTERS = /\b(prepare|apply|auto.?apply|start|run|autopilot|tailor|fill)\b/i;

export async function clickEverything(ctx, helpers, { surfaces = null, routes = null, maxRevealed = 15, perKind = 2, maxPerRoute = 70, depth = 1, log = () => {}, onRow = () => {} } = {}) {
  const { sw, extId, feed } = ctx;
  const { cdpPort, attach, report, hubUrl } = helpers;
  const results = [];
  const listPages = () => fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json()).then((l) => l.filter((t) => t.type === "page"));
  const browser = ctx.browser;
  await browser.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(() => {});
  let downloads = 0;
  browser.ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method === "Browser.downloadWillBegin") downloads++;
  });

  const extBase = `chrome-extension://${extId}`;
  const firstJobUrl = (feed?.jobs || []).map((j) => j.applyUrl || j.url).find(Boolean);
  const hubRoutes = ["today", "jobs", "queue", "tracker", "tracker/pipeline", "inbox", "review", "network", "profile", "resume", "interview", "agencies", "portals", "sources", "settings", "overview"];
  const SURFACES = [
    { name: "web-hub", base: `${hubUrl}/`, routes: hubRoutes.map((r) => `#/${r}`) },
    { name: "ext-hub", base: `${extBase}/hub/index.html`, routes: hubRoutes.map((r) => `#/${r}`) },
    { name: "popup", base: `${extBase}/popup/popup.html`, routes: [""] },
    { name: "sidepanel", base: `${extBase}/sidepanel/sidepanel.html`, routes: [""] },
    ...(firstJobUrl ? [{ name: "job-card", base: firstJobUrl, routes: [""], scope: "jobify" }] : [])
  ].filter((s) => !surfaces || surfaces.includes(s.name));

  for (const surface of SURFACES) {
    // One tab per surface. A click that closes it (the popup closes itself after opening the
    // Hub) or leaves it somewhere else gets a fresh tab on the same route.
    let page = null;
    let target = null;
    let dialogs = 0;
    let fileChoosers = 0;
    const keepTabs = new Set((await listPages()).map((t) => t.id));
    const openTab = async (route) => {
      const before = new Set((await listPages()).map((t) => t.id));
      await sw.eval(`chrome.tabs.create({ url: ${JSON.stringify(surface.base + (route || ""))}, active: true }).then(() => true)`);
      target = null;
      for (let i = 0; i < 40 && !target; i++) {
        await sleep(250);
        target = (await listPages()).find((t) => !before.has(t.id) && t.url.startsWith(surface.base.split("#")[0].replace(/\/$/, "")));
      }
      if (!target) return false;
      keepTabs.add(target.id);
      if (page) page.close();
      page = await attach(target);
      await page.send("Page.enable").catch(() => {});
      await page.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
      const mine = page;
      page.ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === "Page.javascriptDialogOpening") {
          dialogs++;
          mine.send("Page.handleJavaScriptDialog", { accept: msg.params.type === "alert" || msg.params.type === "beforeunload" }).catch(() => {});
        }
        if (msg.method === "Page.fileChooserOpened") fileChoosers++;
      });
      return true;
    };
    const alive = async () => target && (await listPages()).some((t) => t.id === target.id);
    if (!(await openTab(surface.routes[0]))) {
      results.push({ surface: surface.name, route: "", label: "(open surface)", reacted: [], errors: [], problem: "surface did not open" });
      continue;
    }

    const load = async (route, { forgetViewState = false } = {}) => {
      const url = surface.base + route;
      // The Hub keeps filters, the open Profile tab and the Tracker view in localStorage.
      if (forgetViewState) await page.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} return true; })()`).catch(() => {});
      const before = await page.eval("location.href").catch(() => "");
      await page.send("Page.navigate", { url }).catch(() => {});
      // Navigating to the same page with only a new #/route keeps the page's memory; a forced
      // fresh start needs a real reload.
      if (forgetViewState || before.split("#")[0] === url.split("#")[0]) {
        if (forgetViewState || before === url) await page.send("Page.reload", { ignoreCache: true }).catch(() => {});
      }
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        const ok = await page.eval(`document.readyState === "complete"`).catch(() => false);
        if (ok) break;
      }
      // Let the Hub connect to the extension and render its data.
      await sleep(surface.name.endsWith("hub") ? 1800 : surface.name === "job-card" ? 3500 : 1200);
      await page.eval(INSTALL).catch(() => {});
      await page.eval(`window.__lab && window.__lab.roots().length`).catch(() => {});
    };
    const scope = surface.scope || "";
    const list = () => page.eval(collect(scope)).catch(() => []);
    const closeExtraTabs = async () => {
      const extra = (await listPages()).filter((t) => !keepTabs.has(t.id));
      for (const t of extra) await fetch(`http://127.0.0.1:${cdpPort}/json/close/${t.id}`).catch(() => {});
      return extra.map((t) => t.url);
    };
    const settleBack = async (route) => {
      if (!(await alive())) {
        keepTabs.delete(target?.id);
        await openTab(route);
        await load(route);
        return;
      }
      // Close whatever the click opened inside the page, then make sure we are on the route.
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      const href = await page.eval(`location.href`).catch(() => "");
      if (!href.startsWith(surface.base.split("#")[0]) || (route && !href.endsWith(route))) await load(route);
    };

    // Click one control (found again by kind + label + occurrence) and measure the reaction.
    const clickOne = async (want) => {
      const items = await list();
      // Labels carry live counts ("All filters 3", "Needs You 0") and the current choice
      // ("Sort: Highest pay"); match on the label without numbers, then on the kind alone.
      const bare = (t) => String(t || "").replace(/\d[\d,]*/g, "#").replace(/:.*$/, "");
      let same = items.filter((x) => x.kind === want.kind && x.label === want.label);
      if (!same.length) same = items.filter((x) => x.kind === want.kind && bare(x.label) === bare(want.label));
      if (!same.length) {
        const ofKind = items.filter((x) => x.kind === want.kind);
        if (ofKind.length === 1) same = ofKind;
      }
      const it = same[want.nth] || same[0];
      if (!it) {
        const near = items.filter((x) => x.label === want.label || x.kind === want.kind).slice(0, 3).map((x) => `${x.label} [${x.kind}]`);
        return { missing: true, debug: { want: `${want.label} [${want.kind}]`, seen: items.length, near, href: await page.eval("location.href").catch(() => "?") } };
      }
      const errBefore = report.consoleErrors.length;
      const d0 = dialogs, f0 = fileChoosers, dl0 = downloads;
      const s0 = await page.eval(SNAPSHOT.replace("__I__", it.i)).catch(() => null);
      const tabsBefore = (await listPages()).length;
      let clickErr = "";
      let synthetic = false;
      try {
        // A real mouse click (a user gesture, which sidePanel.open and file pickers require)
        // when nothing covers the control; otherwise el.click().
        const at = await page.eval(`(() => {
          const el = window.__lab.els[${it.i}];
          el.scrollIntoView({ block: "center", inline: "center" });
          const r = el.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          let hit = document.elementFromPoint(x, y);
          while (hit && hit.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
          const ok = hit && (hit === el || el.contains(hit) || hit.contains(el));
          if (!ok) el.click();
          return { x, y, ok };
        })()`, 8000);
        if (at.ok) {
          for (const type of ["mousePressed", "mouseReleased"]) {
            await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 }, 5000);
          }
        } else synthetic = true;
      } catch (e) {
        clickErr = e.message.slice(0, 200);
      }
      let reacted = [];
      for (const wait of [700, 1500]) {
        await sleep(wait);
        if (!(await alive())) {
          reacted = ["closed-itself"];
          break;
        }
        const s1 = await page.eval(SNAPSHOT.replace("__I__", it.i)).catch(() => null);
        reacted = [];
        if (!s0 || !s1) reacted.push("reloaded");
        else {
          if (s1.mut > s0.mut) reacted.push("dom");
          if (s1.msgs > s0.msgs) reacted.push("message");
          if (s1.opens > s0.opens) reacted.push("open");
          if (s1.href !== s0.href) reacted.push("navigate");
          if (s1.scroll !== s0.scroll) reacted.push("scroll");
          if (s1.invalidForm) reacted.push("required-field-prompt");
          if (s1.checked !== s0.checked || s1.ariaPressed !== s0.ariaPressed || s1.ariaExpanded !== s0.ariaExpanded || s1.open !== s0.open) reacted.push("state");
        }
        if (dialogs > d0) reacted.push("dialog");
        if (fileChoosers > f0) reacted.push("file-chooser");
        if (downloads > dl0) reacted.push("download");
        if ((await listPages()).length > tabsBefore) reacted.push("tab");
        if (reacted.length) break;
      }
      const opened = await closeExtraTabs();
      const errors = report.consoleErrors.slice(errBefore).map((e) => e.text).filter((t) => !/x-lab-blocked|ERR_TUNNEL|403|net::ERR_/i.test(t));
      return { it, reacted, errors, clickErr, opened, synthetic, s0 };
    };

    for (const route of surface.routes.filter((r) => !routes || routes.some((x) => r === `#/${x}`))) {
      await load(route);
      const baseline = await list();
      const baseKinds = new Set(baseline.map((x) => x.kind + "\u0000" + x.label));
      // Pick what to click: first `perKind` of each kind, safe ones first, destructive ones last.
      const perKindCount = new Map();
      const queue = [];
      const nthOf = new Map();
      for (const x of baseline) {
        const key = x.kind + "\u0000" + x.label;
        const nth = nthOf.get(key) || 0;
        nthOf.set(key, nth + 1);
        const n = perKindCount.get(x.kind) || 0;
        if (n >= perKind) continue;
        perKindCount.set(x.kind, n + 1);
        queue.push({ kind: x.kind, label: x.label, nth, href: x.href, external: x.external, path: [] });
      }
      queue.sort((a, b) => Number(DESTRUCTIVE.test(a.label)) - Number(DESTRUCTIVE.test(b.label)));
      for (let k = queue.length - 1; k >= 0; k--) {
        const why = SKIP.find(([re]) => re.test(queue[k].label));
        if (!why) continue;
        results.push({ surface: surface.name, route: route || "(main)", label: queue[k].label, via: "", kind: queue[k].kind, href: "", reacted: [], opened: [], errors: [], skipped: why[1], problem: "" });
        queue.splice(k, 1);
      }
      const picked = queue.slice(0, maxPerRoute);
      const skipped = queue.length - picked.length;
      log(`  ${surface.name} ${route || "(main)"}: ${picked.length} controls${skipped ? ` (+${skipped} over the cap)` : ""}`);

      for (let qi = 0; qi < picked.length; qi++) {
        const want = picked[qi];
        // Replay the parent clicks that revealed this control.
        const replay = async () => {
          for (const parent of want.path) {
            await clickOne(parent);
            await sleep(500);
          }
          return clickOne(want);
        };
        let r = await replay();
        // An earlier click may have left the page in another state (another tab, a closed
        // drawer, a filtered list): start the page fresh and try once more.
        if (r.missing) {
          await load(route, { forgetViewState: true });
          r = await replay();
        }
        const row = {
          surface: surface.name,
          route: route || "(main)",
          label: want.label,
          via: want.path.map((p) => p.label).join(" › "),
          kind: want.kind,
          href: want.href || "",
          reacted: r.reacted || [],
          opened: r.opened || [],
          errors: r.errors || [],
          synthetic: Boolean(r.synthetic),
          problem: ""
        };
        // Still missing after a real reload: an earlier click changed the lab's data (Pass hid
        // the job, Skip cleared the failed row). Reported, but not a failure of this control.
        if (r.missing) row.note = `not re-tested: gone after an earlier click changed the data (${want.label})`;
        else if (r.clickErr) row.problem = `click threw: ${r.clickErr}`;
        else if (row.errors.length) row.problem = `page error: ${row.errors[0]}`;
        else if (!row.reacted.length && r.s0?.preSelected) row.note = "already selected (no change expected)";
        else if (!row.reacted.length && r.s0?.samePage) row.note = "link to the page already open (no change expected)";
        else if (!row.reacted.length) row.problem = "no reaction";
        results.push(row);
        onRow(row);
        log(`    ${row.problem ? "✗" : row.note ? "·" : "✓"} ${row.via ? row.via + " › " : ""}${row.label || row.kind} ${row.reacted.join(",")} ${row.problem}`);

        // Controls this click revealed (menus, popovers, drawers): queue them one level deeper.
        if (!r.missing && want.path.length < depth && !row.reacted.includes("navigate") && !row.reacted.includes("closed-itself") && row.reacted.some((x) => ["dom", "state"].includes(x))) {
          const now = await list();
          const fresh = now.filter((x) => !baseKinds.has(x.kind + "\u0000" + x.label));
          const freshKinds = new Map();
          let insertAt = qi + 1;
          for (const x of fresh) {
            if (insertAt - qi - 1 >= maxRevealed) break;
            const n = freshKinds.get(x.kind) || 0;
            if (n >= perKind) continue;
            freshKinds.set(x.kind, n + 1);
            baseKinds.add(x.kind + "\u0000" + x.label);
            picked.splice(insertAt++, 0, { kind: x.kind, label: x.label, nth: 0, href: x.href, external: x.external, path: [...want.path, want] });
          }
        }
        // A toggle may have unlocked live submit; the lab keeps dry run on and submit off.
        const unsafe = await sw.eval(`chrome.storage.local.get("jobify_settings").then(async ({ jobify_settings: s }) => {
          if (s && (s.autoSubmitEnabled || s.tailoringDryRun === false)) {
            await chrome.storage.local.set({ jobify_settings: { ...s, autoSubmitEnabled: false, tailoringDryRun: true } });
            return true;
          }
          return false;
        })`).catch(() => false);
        if (unsafe) row.reacted.push("restored-safe-settings");
        // Anything the click started (a fill run, a modal) must not leak into the next click.
        if (RUN_STARTERS.test(want.label) && row.reacted.length) await sleep(800);
        await closeExtraTabs();
        await settleBack(route);
      }
    }
    page.close();
    await fetch(`http://127.0.0.1:${cdpPort}/json/close/${target.id}`).catch(() => {});
    await closeExtraTabs();
  }
  return results;
}
