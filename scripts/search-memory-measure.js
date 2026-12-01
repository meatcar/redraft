import { readFileSync, readdirSync } from "node:fs";
import { strict as assert } from "node:assert";

import { agentBrowser } from "./search/browser";

// NOTE: phases and trials run serially; only the external RSS sampler runs concurrently.
/* oxlint-disable no-await-in-loop */
const label = Bun.argv[2] ?? "before";
const scenario = Bun.argv[3] ?? "huge";
const flags = `--js-flags=--expose-gc${process.env.CONSTRAINED_HEAP ? ` --max-old-space-size=${process.env.CONSTRAINED_HEAP}` : ""},--enable-precise-memory-info,--disable-features=BackForwardCache,--disable-extensions,--no-first-run`;
const agent = (...args) =>
  agentBrowser(
    "context-memory",
    flags,
    "--profile",
    `${process.cwd()}/.cache/context-memory/profile`,
    ...args,
  );
const report = {
  label,
  scenario,
  flags,
  ram: Number(/^MemTotal:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024,
  driverSha256: new Bun.CryptoHasher("sha256")
    .update(await Bun.file(import.meta.path).bytes())
    .digest("hex"),
  phases: [],
};
let page, browser, timer;

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener("close", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(Error("CDP connection closed"));
    }
    pending.clear();
  });
  ws.addEventListener("message", ({ data }) => {
    const reply = JSON.parse(data);
    if (!reply.id) {
      events.push(reply);
      return;
    }
    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    clearTimeout(request.timeout);
    if (reply.error) request.reject(Error(JSON.stringify(reply.error)));
    else request.resolve(reply.result);
  });
  return {
    events,
    close: () => ws.close(),
    call: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const sequence = ++id;
        const timeout = setTimeout(() => {
          pending.delete(sequence);
          reject(Error(`CDP timeout: ${method}`));
        }, 600000);
        pending.set(sequence, { resolve, reject, timeout });
        ws.send(JSON.stringify({ id: sequence, method, params }));
      }),
  };
}

async function evaluate(expression) {
  const result = await page.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function traceRenderer() {
  const start = browser.events.length;
  await browser.call("Tracing.start", {
    categories: "blink.user_timing",
    transferMode: "ReportEvents",
  });
  await evaluate('performance.mark("context-memory-pid")');
  await browser.call("Tracing.end");
  while (!browser.events.slice(start).some((e) => e.method === "Tracing.tracingComplete"))
    await Bun.sleep(10);
  const pids = new Set(
    browser.events
      .slice(start)
      .flatMap((e) =>
        e.method === "Tracing.dataCollected"
          ? e.params.value.filter((v) => v.name === "context-memory-pid").map((v) => v.pid)
          : [],
      ),
  );
  if (pids.size !== 1) throw Error("Renderer PID not unique");
  return [...pids][0];
}

let rendererPid,
  browserPid,
  chromePids = [],
  target;
function parentPid(name) {
  try {
    return Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${name}/status`, "utf8"))[1]);
  } catch {
    return 0;
  }
}
function browserProcesses() {
  const parents = readdirSync("/proc")
    .filter((n) => /^\d+$/.test(n))
    .map((name) => [Number(name), parentPid(name)]);
  const found = new Set([browserPid]);
  for (const parent of found)
    for (const [pid, ppid] of parents) if (ppid === parent) found.add(pid);
  return [...found];
}
const rss = (pid) => {
  try {
    return Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) * 1024;
  } catch {
    return 0;
  }
};
const pss = (pid) => {
  try {
    return (
      Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))[1]) * 1024
    );
  } catch {
    return 0;
  }
};
let refreshed = 0;
function memory() {
  if (Date.now() - refreshed > 250) {
    chromePids = browserProcesses();
    refreshed = Date.now();
  }
  return {
    at: Date.now(),
    renderer: rss(rendererPid),
    browserTotal: chromePids.reduce((sum, pid) => sum + rss(pid), 0),
    browserPss: chromePids.reduce((sum, pid) => sum + pss(pid), 0),
  };
}
const memoryLimits = { renderer: 700 * 1048576, browserPss: 900 * 1048576 };
const exceedsMemoryLimit = (sample) =>
  Object.entries(memoryLimits).some(([key, limit]) => sample[key] > limit);

async function heapAfterGc() {
  await page.call("HeapProfiler.collectGarbage");
  return page.call("Runtime.getHeapUsage");
}

async function phase(name, expression) {
  const samples = [];
  let termination = null;
  const processes = new Set();
  let fail;
  const failure = new Promise((_, reject) => {
    fail = reject;
  });
  const sample = () => {
    const current = memory();
    chromePids.forEach((pid) => processes.add(pid));
    samples.push(current);
    if (!current.renderer) {
      termination = "renderer exited";
      fail(Error("Measured renderer process exited"));
    }
    if (!termination && exceedsMemoryLimit(current)) {
      termination = "watchdog";
      browser.call("Target.closeTarget", { targetId: target.id }).catch(() => {});
    }
  };
  sample();
  timer = setInterval(sample, 25);
  let outcome;
  try {
    outcome = await Promise.race([evaluate(expression), failure]);
  } catch (error) {
    outcome = { error: String(error) };
  }
  const heap = termination
    ? undefined
    : await heapAfterGc().catch((error) => ({ error: String(error) }));
  clearInterval(timer);
  sample();
  const result = {
    name,
    outcome,
    stopped: termination === "watchdog",
    crashed: termination === "renderer exited",
    processes: [...processes],
    peakRenderer: Math.max(...samples.map((s) => s.renderer)),
    peakBrowserSumRss: Math.max(...samples.map((s) => s.browserTotal)),
    peakBrowserPss: Math.max(...samples.map((s) => s.browserPss)),
    postGcRenderer: rss(rendererPid),
    postGcProcesses: chromePids.map((pid) => ({ pid, rss: rss(pid), pss: pss(pid) })),
    heap,
    samples,
  };
  report.phases.push(result);
  await Bun.write(
    `.cache/context-memory/${label}-${scenario}.json`,
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify({ ...result, samples: undefined }));
  if (termination) throw Error(`Trial stopped: ${String(termination)}`);
  return outcome;
}

async function appIndex() {
  await evaluate("localStorage.clear(); true");
  await phase("app-load", "location.href='/app.html'; true");
  await Bun.sleep(1500);
  report.appRendererPid = await traceRenderer();
  assert.equal(report.appRendererPid, rendererPid, "Verify renderer accounting after navigation");
  await evaluate(
    "window.reads=0;window.readBytes=0;const text=File.prototype.text;File.prototype.text=function(){window.reads++;window.readBytes+=this.size;return text.call(this)};window.showDirectoryPicker=async()=>await(await navigator.storage.getDirectory()).getDirectoryHandle('memory');true",
  );
  return phase(
    "app-index",
    `(async()=>{document.querySelector('[aria-label="Context folder"]').click();await new Promise(r=>setTimeout(r,100));while(document.body.innerText.includes('Indexing'))await new Promise(r=>setTimeout(r,50));return {text:document.body.innerText,disclosure:document.querySelector('details').textContent,reads:window.reads,bytes:window.readBytes}})()`,
  );
}

try {
  const readyDeadline = Date.now() + 30000;
  while (
    !(await fetch("http://localhost:3003/")
      .then((r) => r.ok)
      .catch(() => false))
  ) {
    if (Date.now() > readyDeadline) throw Error("Memory harness server not ready");
    await Bun.sleep(100);
  }
  report.appSha256 = new Bun.CryptoHasher("sha256")
    .update(await (await fetch("http://localhost:3003/app.html")).arrayBuffer())
    .digest("hex");
  report.coreSha256 = new Bun.CryptoHasher("sha256")
    .update(await (await fetch("http://localhost:3003/core.js")).arrayBuffer())
    .digest("hex");
  await agent("open", "http://localhost:3003/");
  await agent("set", "viewport", "1280", "720", "2");
  const browserUrl = (await agent("get", "cdp-url")).trim();
  const endpoint = `http://${new URL(browserUrl).host}`;
  const targets = await (await fetch(`${endpoint}/json/list`)).json();
  target = targets.find((t) => t.url.includes(":3003/"));
  page = await connect(target.webSocketDebuggerUrl);
  browser = await connect(browserUrl);
  browserPid = (await browser.call("SystemInfo.getProcessInfo")).processInfo.find(
    (p) => p.type === "browser",
  ).id;
  report.accounting =
    "25 ms /proc RSS and PSS; browser PID plus all Linux descendants, refreshed every 250 ms; RSS sum double-counts shared pages. Post-GC CDP heap is reported separately.";
  report.browserPid = browserPid;
  report.browserCgroup = readFileSync(`/proc/${browserPid}/cgroup`, "utf8").trim();
  report.memoryLimits = memoryLimits;
  report.workloadLimit = readFileSync(
    "/sys/fs/cgroup/amp.slice/amp-workload.slice/memory.max",
    "utf8",
  ).trim();
  await page.call("Inspector.enable");
  for (const other of targets.filter((t) => t.type === "page" && t.id !== target.id))
    await browser.call("Target.closeTarget", { targetId: other.id });
  report.version = await browser.call("Browser.getVersion");
  rendererPid = await traceRenderer();
  report.rendererPid = rendererPid;
  report.jsHeapLimit = await evaluate("performance.memory.jsHeapSizeLimit");
  await evaluate("import('/core.js').then(h => {window.h=h;return true})");
  if (scenario === "huge") {
    if (!process.env.REUSE) {
      await phase("clear", "h.clear()");
      await phase("seed", "h.seed(2400,900000,'mixed')");
    }
    const result = await appIndex();
    assert.equal(result.reads, 0);
    assert.match(result.text, /2,160,000,000 exceeds 25,165,824/);
    assert.ok(!result.text.includes("Complete:"));
  } else if (["real-app", "app-churn"].includes(scenario)) {
    await phase("clear", "h.clear()");
    await phase("seed", "h.seedReal()");
    const result = await appIndex();
    assert.equal(result.reads, 3760);
    assert.equal(result.bytes, 20530560);
    assert.match(result.text, /3760 files · 29947 sections/);
    assert.match(result.disclosure, /20,530,560 bytes fully indexed/);
    assert.match(result.disclosure, /at most 16 distinct query words/);
    if (scenario === "real-app" && process.env.CAPTURE) {
      await agent("screenshot", `${process.cwd()}/.amp/in/artifacts/context-real-complete.png`);
      await agent("click", "header summary");
      await evaluate("document.querySelector('header details>div').scrollTop=10000;true");
      await agent("screenshot", `${process.cwd()}/.amp/in/artifacts/context-real-coverage.png`);
      await agent("click", "header summary");
    }
    if (scenario === "app-churn") {
      const stopped = await phase(
        "app-repick-without-forced-gc",
        `(async()=>{
        const complete=[];
        for(let attempt=2;attempt<=16;attempt++){
          document.querySelector('header button[aria-label^="Context folder"]').click();
          await new Promise(r=>setTimeout(r,100));
          while(document.body.innerText.includes('Indexing'))await new Promise(r=>setTimeout(r,50));
          const error=document.querySelector('[role="alert"]')?.textContent;
          if(error)return {attempt,error,complete,text:document.body.innerText,reads:window.reads,bytes:window.readBytes};
          complete.push(document.querySelector('[role="status"]').textContent);
        }
        throw Error('Missing page work limit');
      })()`,
      );
      assert.match(stopped.error, /filesystem-credit.*Reload/);
      assert.equal(stopped.attempt, 6);
      assert.equal(stopped.complete.length, 4);
      assert.ok(stopped.complete.every((text) => /3760 files · 29947 sections/.test(text)));
      assert.ok(stopped.bytes <= 134217728);
      assert.ok(!stopped.text.includes("Complete:"));
      if (process.env.CAPTURE) {
        await agent("screenshot", `${process.cwd()}/.amp/in/artifacts/context-work-exhausted.png`);
        await agent("set", "viewport", "390", "844", "2");
        assert.equal(await evaluate("document.documentElement.scrollWidth>innerWidth"), false);
        await agent(
          "screenshot",
          `${process.cwd()}/.amp/in/artifacts/context-work-exhausted-narrow.png`,
        );
      }
      const recovered = await appIndex();
      assert.equal(recovered.reads, 3760);
      assert.equal(recovered.bytes, 20530560);
      assert.match(recovered.text, /Complete: 3760 files · 29947 sections/);
      report.reloadRecovery = { reads: recovered.reads, bytes: recovered.bytes };
    }
    if (scenario === "real-app")
      await phase(
        "app-forget",
        `(async()=>{document.querySelector('[aria-label="Forget context folder"]').click();await new Promise(r=>setTimeout(r,100));return document.body.innerText})()`,
      );
  } else if (scenario === "tiny-reads") {
    await phase("clear", "h.clear()");
    await phase("seed", "h.seed(1,0,'prose')");
    assert.equal((await phase("open", "h.open()")).status.files, 1);
    const result = await phase(
      "empty-read-equality-and-one-over-without-forced-gc",
      `(async()=>{
      for(let i=0;i<99997;i++)if(await h.index.read('note-0.md')!=='')throw Error('Unexpected text');
      return {error:await h.index.read('note-0.md').catch(String),...h.stats()};
    })()`,
    );
    assert.match(result.error, /100,001.*100,000.*Reload/);
    assert.equal(result.status.files, 0);
    assert.equal(result.reads, 99998);
  } else if (scenario === "reads-exact") {
    await phase("clear", "h.clear()");
    await phase("seed", "h.seed(1,524288,'prose')");
    assert.equal((await phase("open", "h.open()")).reads, 1);
    const result = await phase(
      "read-equality-and-one-over-without-forced-gc",
      `(async()=>{
      for(let i=0;i<255;i++)if((await h.index.read('note-0.md')).length!==524288)throw Error('Incomplete read');
      const equality={reads:h.reads,status:h.index.status};
      const error=await h.index.read('note-0.md').catch(String);
      return {equality,error,...h.stats()};
    })()`,
    );
    assert.equal(result.equality.reads, 256);
    assert.equal(result.equality.status.files, 1);
    assert.match(result.error, /134,742,016.*134,217,728.*Reload/);
    assert.equal(result.status.files, 0);
    assert.equal(result.reads, 256);
  } else if (scenario === "scans-exact") {
    await phase("clear", "h.clear()");
    await phase("seed", "h.seedScanBoundary()");
    const result = await phase(
      "scan-equality-and-one-over-without-forced-gc",
      `(async()=>{
      for(let i=0;i<20;i++)if(await h.enumerate()!==4999)throw Error('Incomplete scan');
      return {completeScans:20,error:await h.enumerate().catch(String)};
    })()`,
    );
    assert.equal(result.completeScans, 20);
    assert.match(result.error, /100,001.*100,000.*Reload/);
  } else if (scenario === "metadata") {
    if (!process.env.REUSE) {
      await phase("clear", "h.clear()");
      await phase("seed", "h.seedReal()");
    }
    let stopped = false;
    for (let scan = 0; scan < 64; scan++) {
      const result = await phase(
        `enumerate-${scan}`,
        "h.enumerate().catch(error=>({error:String(error)}))",
      );
      if (result.error) {
        assert.match(result.error, /filesystem-credit.*Reload/);
        stopped = true;
        break;
      }
      assert.equal(result, 3760);
    }
    assert.ok(stopped, "Metadata work must stop before unbounded native growth");
    await phase("settle", "new Promise(r=>setTimeout(r,5000))");
  } else if (scenario === "amplified") {
    await phase("clear", "h.clear()");
    await phase("seed", "h.seed(1,900000,'headings')");
    const opened = await phase("open", "h.open()");
    assert.match(opened.error, /Expanded index characters/);
  } else if (["burst", "body-work"].includes(scenario)) {
    const revisions = Number(process.env.BURST_EDITS ?? 128);
    assert.ok(Number.isSafeInteger(revisions) && revisions > 0);
    await phase("clear", "h.clear()");
    const real = scenario === "burst";
    await phase("seed", real ? "h.seedReal()" : "h.seed(24,900000,'prose')");
    assert.equal((await phase("open", "h.open()")).status?.files, real ? 3760 : 24);
    if (real) {
      const covered = await phase("coverage", "h.coverage()");
      assert.deepEqual(covered.missing, []);
      assert.equal(covered.status.bytes, 20530560);
    }
    const result = await phase(
      `burst-${revisions}-edits-without-forced-gc`,
      `(async()=>{
        for(let revision=1;revision<=${revisions};revision++){
          await h.seed(2,900000,'prose',revision);
          const synced=await h.sync();
          if(synced.error)return {completed:revision-1,error:synced.error,...h.stats()};
          const current=await h.probe('canary0revision'+revision);
          if(current.error)return {completed:revision-1,error:current.error,...h.stats()};
          const previous=await h.probe('canary0revision'+(revision-1));
          if(current.hits?.length!==1||previous.hits?.length!==0)throw Error('Stale burst revision '+revision);
        }
        return {revisions:${revisions},...h.stats()};
      })()`,
    );
    assert.match(result.error, real ? /filesystem-credit.*Reload/ : /read-byte.*Reload/);
    assert.equal(result.status.files, 0);
    assert.equal(result.terms, 0);
    assert.equal(result.dirt, 0);
    assert.ok((await phase("blocked-search", "h.probe('support')")).error);
    assert.match(await phase("blocked-read", "h.index.read('note-0.md').catch(String)"), /budget/);
    assert.ok((await phase("repick", "h.index.close().then(()=>h.open())")).error);
    await phase("forget", "h.clear()");
  } else if (scenario === "real") {
    if (!process.env.REUSE) {
      await phase("clear", "h.clear()");
      await phase("seed", "h.seedReal()");
    }
    const opened = await phase("open", "h.open()");
    assert.equal(opened.reads, 3760);
    assert.equal(opened.status?.files, 3760);
    const covered = await phase("coverage", "h.coverage()");
    assert.deepEqual(covered.missing, []);
    assert.equal(covered.status.bytes, 20530560);
    await phase(
      "broad-search",
      "h.probe('the and to of is in for you with your can on this are from that')",
    );
    for (let revision = 0; revision < 16; revision++) {
      await phase(`write-${revision}`, `h.seed(1,1200,'unique',${revision})`);
      await phase(`sync-${revision}`, "h.sync().then(() => h.stats())");
      const found = await phase(
        `probe-${revision}`,
        `Promise.all([h.probe('canary0revision${revision}'),h.probe('canary0revision${revision - 1}')])`,
      );
      assert.equal(found[0].hits?.length, 1);
      if (revision > 0) assert.equal(found[1].hits?.length, 0);
    }
    await phase("delete-canary", "h.remove(1).then(() => h.sync()).then(() => h.stats())");
    assert.equal((await phase("deleted-probe", "h.probe('canary0revision15')")).hits.length, 0);
    await phase("empty-folder", "h.empty().then(() => h.sync()).then(() => h.stats())");
    await phase("forget", "h.clear()");
  } else if (scenario === "boundaries") {
    for (const kind of (
      process.env.CASES ?? "file,bytes,vocabulary,chunks,postings,expanded,path,entries,paths"
    ).split(",")) {
      await phase(`${kind}-seed`, `h.boundary(${JSON.stringify(kind)})`);
      const accepted = await phase(
        `${kind}-at-limit`,
        "h.open().then(result => ({result, stats:h.stats()}))",
      );
      assert.ok(!accepted.result.error, JSON.stringify(accepted));
      if (kind === "postings" || kind === "combined") {
        const query = Array.from({ length: 16 }, (_, i) => `a${i + 3}`).join(" ");
        assert.equal(
          (await phase("postings-broad-query", `h.probe(${JSON.stringify(query)})`)).hits?.length,
          6,
        );
        const rejected = await phase(
          "query-over-limit",
          `h.probe(${JSON.stringify(`${query} a99`)})`,
        );
        assert.match(rejected.error, /16 distinct query words/);
        assert.ok(rejected.status.files > 0);
      }
      if (kind === "combined")
        for (let scan = 0; scan < 5; scan++)
          assert.equal((await phase(`combined-rescan-${scan}`, "h.sync()")).reads, 0);
      if (kind === "combined" && process.env.WORK_EXHAUSTION) {
        const searches = Number(process.env.SEARCHES_PER_REFRESH ?? 1);
        assert.ok(Number.isSafeInteger(searches) && searches > 0 && searches <= 6);
        report.searchesPerRefresh = searches;
        const stopped = await phase(
          "combined-search-refresh-until-work-limit-without-forced-gc",
          `(async()=>{
            let complete=0,queries=0;
            for(let i=0;i<64;i++){
              const refreshed=await h.sync();
              if(refreshed.error)return {...refreshed,complete,queries,...h.stats()};
              for(let search=0;search<${searches};search++){
                const result=await h.probe(Array.from({length:16},(_,i)=>'a'+(i+3)).join(' '));
                if(result.error)return {...result,complete,queries,...h.stats()};
                if(result.hits.length!==6)throw Error('Incomplete broad search');
                queries++;
              }
              complete++;
            }
            throw Error('Missing work rejection');
          })()`,
        );
        assert.match(stopped.error, /(?:filesystem-credit|read-byte).*Reload/);
        assert.equal(stopped.status.files, 0);
        assert.equal(stopped.terms, 0);
        continue;
      }
      if (kind === "vocabulary")
        assert.equal(
          (await phase("vocabulary-prefix-query", "h.probe('t000 t0000 t00000 t000000 t0000000')"))
            .hits?.length,
          6,
        );
      await phase(`${kind}-over-write`, `h.boundary(${JSON.stringify(kind)},true)`);
      const rejected = await phase(
        `${kind}-over-limit`,
        "h.sync().then(result => ({result, stats:h.stats()}))",
      );
      assert.ok(rejected.result.error, JSON.stringify(rejected));
      assert.equal(rejected.stats.status.files, 0);
      assert.equal(rejected.stats.terms, 0);
      assert.ok((await phase(`${kind}-blocked-search`, "h.probe('sentinel')")).error);
    }
    await phase("forget", "h.clear()");
  } else {
    assert.ok(["prose", "unicode"].includes(scenario), `Unknown scenario: ${scenario}`);
    await phase("clear", "h.clear()");
    await phase("seed", `h.seed(24,900000,${JSON.stringify(scenario)})`);
    assert.equal((await phase("open", "h.open()")).status?.files, 24);
    assert.equal((await phase("probe", "h.probe('canary0revision0')")).hits?.length, 1);
    for (let revision = 1; revision <= 12; revision++) {
      await phase(`write-${revision}`, `h.seed(2,900000,${JSON.stringify(scenario)},${revision})`);
      await phase(`sync-${revision}`, "h.sync()");
      const found = await phase(
        `probe-${revision}`,
        `Promise.all([h.probe('canary0revision${revision}'),h.probe('canary0revision${revision - 1}')])`,
      );
      assert.equal(found[0].hits?.length, 1);
      assert.equal(found[1].hits?.length, 0);
    }
    await phase("delete", "h.remove(24)");
    await phase("deleted-sync", "h.sync()");
    await phase("deleted-probe", "h.probe('support')");
    await phase("forget", "h.clear()");
  }
} catch (error) {
  report.error = String(error);
  await Bun.write(
    `.cache/context-memory/${label}-${scenario}.json`,
    JSON.stringify(report, null, 2),
  );
  console.error(String(error));
  process.exitCode = 1;
} finally {
  clearInterval(timer);
  page?.close();
  browser?.close();
  await agent("close");
}
