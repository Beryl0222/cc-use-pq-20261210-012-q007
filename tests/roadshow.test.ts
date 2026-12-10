import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { issue } from "../src/archive.js";
import { auditBundle } from "../src/bundle.js";
import { desk } from "../src/copydesk.js";
import { compareExhibits, issueExhibit, verifyExhibit } from "../src/exhibit-record.js";
import { exhibition } from "../src/exhibition.js";
import { checkPages } from "../src/page-proof.js";
import { sha } from "../src/receipts.js";

// 同一段城巷影像有两个经不同审核的发布形态：MetroA（甲方需要的完整字幕版）
// 与 MetroB（乙方设备只接收的版本）。两者文件大小与已确认的话语范围都不同。
const article = '<article id="Alley" revision="1" received="5" publisher="Press">'
  + '<passage id="Scene" lang="zh">望巷桥头老井边</passage>'
  + '<cite passage="Scene" from="0" to="2" media="MetroA" alternate="MetroB" start="10" stop="20"/>'
  + '<cite passage="Scene" from="2" to="5" media="MetroA" alternate="MetroB" start="40" stop="60"/>'
  + '<cite passage="Scene" from="5" to="7" media="MetroB" start="70" stop="80"/>'
  + '</article>';

const metroA = (stop: number) => ({ id: "MetroA", languages: ["zh"], duration: 100, received: 10,
  available: [{ start: 0, stop }] });
const metroB = { id: "MetroB", languages: ["zh"], duration: 100, received: 12,
  available: [{ start: 50, stop: 100 }] };
const ownership = [{ article: "Alley", publisher: "Press" }];

function proof(from: number, to: number, page: number, panel: string, medium: string, checkedAt: number) {
  return { article: "Alley", revision: 1, passage: "Scene", from, to, page, panel, medium, checkedAt };
}

// 两个展点：甲方 North 需要完整字幕（开头+中段两个必需面板），乙方 South 只收 MetroB。
const routes = [
  { id: "North", required: true, pages: [1, 2],
    panels: [{ page: 1, panel: "Open" }, { page: 2, panel: "Mid" }] },
  { id: "South", required: true, pages: [3], panels: [{ page: 3, panel: "Close" }] },
];

async function roadshow() {
  const dir = await mkdtemp(join(tmpdir(), "roadshow-"));
  const get = (name: string) => join(dir, name);
  const json = async (name: string, value: unknown) => {
    await writeFile(get(name), JSON.stringify(value));
    return get(name);
  };
  await writeFile(get("alley.xml"), article);
  const manifest = await json("sources.json", { sources: [{ id: "AlleySrc", file: "alley.xml" }] });
  const catalogues = {
    // 第一批许可：MetroA 只确认 [0,50)，MetroB 只确认 [50,100)，中段 [40,60) 两版各有一半
    partial: await json("catalogue-partial.json", { book: "Laneways", ownership, media: [metroA(50), metroB] }),
    // 许可到齐：MetroA 确认扩展到 [0,60)，中段字幕完整落在 MetroA 一版上
    complete: await json("catalogue-complete.json", { book: "Laneways", ownership, media: [metroA(60), metroB] }),
  };
  const bytesA = Buffer.alloc(8000, 0x61);
  const bytesB = Buffer.alloc(6000, 0x62);
  await writeFile(get("metro-a.bin"), bytesA);
  await writeFile(get("metro-b.bin"), bytesB);
  const assetA = { id: "MetroA", file: "metro-a.bin", length: bytesA.length, hash: sha(bytesA) };
  const assetB = { id: "MetroB", file: "metro-b.bin", length: bytesB.length, hash: sha(bytesB) };
  const assets = {
    partial: await json("assets-partial.json", { assets: [assetA] }),
    full: await json("assets-full.json", { assets: [assetA, assetB] }),
  };
  const plans = {
    full: await json("plan.json", { schema: "gazette-exhibit/1", programme: "Roadshow", budget: 14000, routes }),
    tight: await json("plan-tight.json", { schema: "gazette-exhibit/1", programme: "Roadshow", budget: 13999, routes }),
  };
  return { get, json, manifest, catalogues, assets, plans, bytesA, bytesB,
    close: () => rm(dir, { recursive: true, force: true }) };
}

test("half-licensed subtitles from two versions stay pending and are never spliced", async t => {
  const w = await roadshow();
  t.after(w.close);
  const inputs = { manifest: w.manifest, catalogue: w.catalogues.partial, width: 4096 };
  const first = await issue(inputs, 15, w.get("r1.json"));
  const mid = first.report.articles[0].outcomes[1];
  assert.equal(mid.status, "unresolved");
  assert.deepEqual(mid.review.map(row => [row.id, row.status, row.gaps]), [
    ["MetroA", "missing_coverage", [{ start: 50, stop: 60 }]],
    ["MetroB", "missing_coverage", [{ start: 40, stop: 50 }]],
  ]);
  const board = await desk(w.get("r1.json"));
  assert.deepEqual(board.placements.map(row => [row.from, row.to, row.medium]),
    [[0, 2, "MetroA"], [5, 7, "MetroB"]]);
  assert.deepEqual(board.pending.map(row => [row.from, row.to, row.reason]), [[2, 5, "unresolved"]]);
  const second = await issue({ ...inputs, catalogue: w.catalogues.complete }, 35, w.get("r2.json"));
  assert.equal(second.report.articles[0].outcomes[1].selected, "MetroA");
  assert.deepEqual((await desk(w.get("r2.json"))).pending, []);
});

test("a required route is never signed complete while any required subtitle is unlicensed or undelivered", async t => {
  const w = await roadshow();
  t.after(w.close);
  const r1 = await issue({ manifest: w.manifest, catalogue: w.catalogues.partial, width: 4096 }, 15, w.get("r1.json"));
  // 审批资料分块送达：第一批许可只确认开头字幕(c1@20)，乙方段字幕(c3@30)随后才到
  const proofs = await w.json("proofs-r1.json", { schema: "gazette-pages/1", book: "Laneways",
    report: r1.checksum, proofs: [proof(0, 2, 1, "Open", "MetroA", 20), proof(5, 7, 3, "Close", "MetroB", 30)] });
  const run = (assets: string, cutoff: number) =>
    exhibition(w.get("r1.json"), proofs, assets, w.plans.full, cutoff);
  const early = await run(w.assets.partial, 25);
  assert.equal(early.programState, "required_route_pending");
  assert.equal(early.consumed, 0);
  assert.deepEqual(early.stops.map(stop => [stop.id, stop.approved]), [["North", false], ["South", false]]);
  const noFile = await run(w.assets.partial, 30);
  assert.deepEqual(noFile.stops[1].unresolved, [{ page: 3, medium: "MetroB", reason: "not_listed" }]);
  const delivered = await run(w.assets.full, 30);
  assert.deepEqual(delivered.stops.map(stop => [stop.id, stop.approved, stop.committedBytes]),
    [["North", false, 0], ["South", true, 6000]]);
  assert.equal(delivered.programState, "required_route_pending");
});

test("the signed tour charges each shared file once, stays within capacity, and cites delivery evidence", async t => {
  const w = await roadshow();
  t.after(w.close);
  const r1 = await issue({ manifest: w.manifest, catalogue: w.catalogues.partial, width: 4096 }, 15, w.get("r1.json"));
  const proofsR1 = await w.json("proofs-r1.json", { schema: "gazette-pages/1", book: "Laneways",
    report: r1.checksum, proofs: [proof(0, 2, 1, "Open", "MetroA", 20), proof(5, 7, 3, "Close", "MetroB", 30)] });
  const r2 = await issue({ manifest: w.manifest, catalogue: w.catalogues.complete, width: 4096 }, 35, w.get("r2.json"));
  // 随后到齐的审批里混有一份错绑 MetroB 的中段打样，必须判 wrong_medium，不得使用共享文件
  const proofs = await w.json("proofs-r2.json", { schema: "gazette-pages/1", book: "Laneways",
    report: r2.checksum, proofs: [
      proof(0, 2, 1, "Open", "MetroA", 36),
      proof(2, 5, 2, "Mid", "MetroA", 40),
      proof(2, 5, 2, "Mid", "MetroB", 41),
      proof(5, 7, 3, "Close", "MetroB", 38),
    ] });
  const pages = await checkPages(w.get("r2.json"), proofs, 41);
  assert.deepEqual(pages.audit.map(row => row.code), ["verified", "verified", "wrong_medium", "verified"]);
  assert.equal(pages.missing.length, 0);

  const inputs = { report: w.get("r2.json"), proofs, assets: w.assets.full, plan: w.plans.full };
  const ready = await exhibition(inputs.report, inputs.proofs, inputs.assets, inputs.plan, 41);
  assert.equal(ready.programState, "ready");
  // 甲方两段字幕共用同一文件只计一份；两个版本不互指，各占各的一份
  assert.deepEqual(ready.stops.map(stop => [stop.id, stop.committedBytes, stop.media]),
    [["North", 8000, ["MetroA"]], ["South", 6000, ["MetroB"]]]);
  assert.deepEqual(ready.selection, ["MetroA", "MetroB"]);
  assert.equal(ready.consumed, 14000);
  // 实测字节和不得超过盘容量：少一字节，后处理的必需路线按 byte_budget 挂起
  const tight = await exhibition(inputs.report, inputs.proofs, inputs.assets, w.plans.tight, 41);
  assert.deepEqual(tight.stops.map(stop => [stop.id, stop.reason]), [["North", "ready"], ["South", "byte_budget"]]);
  assert.ok(tight.consumed <= 13999);

  // 承办人签发同一次外展包，复验一致，并可与许可到齐前的记录按时间比较
  const earlyInputs = { report: w.get("r1.json"), proofs: proofsR1, assets: w.assets.full, plan: w.plans.full };
  const early = await issueExhibit(earlyInputs, 30, w.get("exhibit-early.json"));
  const final = await issueExhibit(inputs, 41, w.get("exhibit-final.json"));
  assert.equal((await verifyExhibit(earlyInputs, w.get("exhibit-early.json"))).checksum, early.checksum);
  assert.equal((await verifyExhibit(inputs, w.get("exhibit-final.json"))).checksum, final.checksum);
  const diff = await compareExhibits(w.get("exhibit-early.json"), w.get("exhibit-final.json"));
  assert.deepEqual(diff.media, { released: [], added: ["MetroA"] });
  assert.deepEqual(diff.updates.map(row => [row.id, row.before?.reason, row.after?.reason]),
    [["North", "missing_proof_or_asset", "ready"]]);

  // 装盘结果：每项必需字幕对应哪一份完成送达的证据（打样 + 实测文件指纹）
  const bundle = await auditBundle(w.get("r2.json"), w.assets.full, 14000);
  assert.equal(bundle.bytes, 14000);
  assert.deepEqual(bundle.deferred, []);
  const evidence = ready.stops.flatMap(stop => stop.pages.flatMap(page => {
    const row = pages.pages.find(item => item.page === page);
    assert.ok(row);
    return row.panels.map(panel => ({
      route: stop.id, page, panel: panel.panel, medium: panel.medium, checkedAt: panel.checkedAt,
      asset: bundle.available.find(item => item.medium === panel.medium)?.checksum,
    }));
  }));
  assert.deepEqual(evidence, [
    { route: "North", page: 1, panel: "Open", medium: "MetroA", checkedAt: 36, asset: sha(w.bytesA) },
    { route: "North", page: 2, panel: "Mid", medium: "MetroA", checkedAt: 40, asset: sha(w.bytesA) },
    { route: "South", page: 3, panel: "Close", medium: "MetroB", checkedAt: 38, asset: sha(w.bytesB) },
  ]);
});
