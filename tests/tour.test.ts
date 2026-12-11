import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tourDisk } from "../src/tour.js";
import { tourDisk as tourDiskShim } from "../src/tour-disk.js";
import { compareTours, issueTour, verifyTour } from "../src/tour-record.js";
import { sha } from "../src/receipts.js";

async function tourWorkdir() {
  const path = await mkdtemp(join(tmpdir(), "tour-disk-"));
  const get = (name: string) => join(path, name);
  const json = (name: string, value: unknown) => writeFile(get(name), JSON.stringify(value));
  return { path, get, json, close: () => rm(path, { recursive: true, force: true }) };
}

const masterBytes = Buffer.from("city-alley-master-release-full-audit-0001");
const deviceBytes = Buffer.from("city-alley-device-cut-only-opening-audit-0002");

function canonicalPlan(capacity: number) {
  return {
    schema: "gazette-tour/1", package: "Pack-2026-12", work: "CityAlley", capacity,
    devices: [
      { id: "ClientA", accepts: ["AlleyMaster"] },
      { id: "VendorB", accepts: ["AlleyDevice"] },
    ],
    routes: [
      { id: "SiteA", required: true, device: "ClientA", subtitles: [
        { id: "Open", start: 0, stop: 10 },
        { id: "Middle", start: 10, stop: 20 },
        { id: "End", start: 20, stop: 30 },
      ] },
      { id: "SiteB", required: true, device: "VendorB", subtitles: [
        { id: "Open", start: 0, stop: 10 },
      ] },
    ],
  };
}

function canonicalReleases() {
  return { schema: "gazette-releases/1", work: "CityAlley", releases: [
    { id: "AlleyMaster", name: "城巷影像", file: "master.mp4", length: masterBytes.length,
      hash: sha(masterBytes), scope: [{ start: 0, stop: 30 }], audit: "Audit-Full-1" },
    { id: "AlleyDevice", name: "城巷影像", file: "device.mp4", length: deviceBytes.length,
      hash: sha(deviceBytes), scope: [{ start: 0, stop: 12 }], audit: "Audit-Device-2" },
  ] };
}

function completeSubtitles() {
  return { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
    { id: "LIC-A-OPEN", release: "AlleyMaster", received: 10, covers: [{ start: 0, stop: 10 }] },
    { id: "LIC-A-REST", release: "AlleyMaster", received: 30, covers: [{ start: 10, stop: 30 }] },
    { id: "LIC-B-OPEN", release: "AlleyDevice", received: 20, covers: [{ start: 0, stop: 10 }] },
  ] };
}

async function canonicalFixture() {
  const w = await tourWorkdir();
  await Promise.all([
    writeFile(w.get("master.mp4"), masterBytes),
    writeFile(w.get("device.mp4"), deviceBytes),
    w.json("plan.json", canonicalPlan(masterBytes.length + deviceBytes.length)),
    w.json("releases.json", canonicalReleases()),
    w.json("subtitles.json", completeSubtitles()),
  ]);
  const paths = { plan: w.get("plan.json"), releases: w.get("releases.json"), subtitles: w.get("subtitles.json") };
  return { ...w, paths };
}

function stopMap(result: Awaited<ReturnType<typeof tourDisk>>) {
  return new Map(result.routes.map(stop => [stop.id, stop]));
}

test("chunked licenses accumulate by release and every cue traces to a delivered evidence", async t => {
  const w = await canonicalFixture();
  t.after(w.close);
  const run = (at: number) => tourDisk(w.paths.plan, w.paths.releases, w.paths.subtitles, at);

  const early = await run(25);
  assert.equal(early.packageState, "required_route_pending");
  assert.deepEqual(early.selection, [sha(deviceBytes)]);
  assert.equal(early.bytes, deviceBytes.length);
  const earlyStops = stopMap(early);
  const siteAEarly = earlyStops.get("SiteA")!;
  assert.equal(siteAEarly.approved, false);
  assert.equal(siteAEarly.reason, "missing_subtitle_evidence");
  assert.equal(siteAEarly.release, null);
  assert.equal(siteAEarly.committedBytes, 0);
  const masterCandidate = siteAEarly.candidates[0];
  assert.equal(masterCandidate.release, "AlleyMaster");
  assert.equal(masterCandidate.groupState, "partial");
  assert.deepEqual(masterCandidate.cues.map(cue => [cue.id, cue.state, cue.evidence]), [
    ["Open", "authorized", "LIC-A-OPEN"],
    ["Middle", "missing", null],
    ["End", "missing", null],
  ]);
  assert.deepEqual(siteAEarly.unresolved.map(row => [row.reason, row.cue ?? null, row.release]), [
    ["subtitle_not_authorized", "Middle", "AlleyMaster"],
    ["subtitle_not_authorized", "End", "AlleyMaster"],
  ]);
  const siteBEarly = earlyStops.get("SiteB")!;
  assert.equal(siteBEarly.approved, true);
  assert.equal(siteBEarly.release, "AlleyDevice");
  assert.equal(siteBEarly.committedBytes, deviceBytes.length);
  assert.deepEqual(early.evidence.map(line => [line.route, line.cue, line.evidence]), [
    ["SiteB", "Open", "LIC-B-OPEN"],
  ]);

  const late = await run(40);
  assert.equal(late.packageState, "ready");
  assert.equal(late.bytes, masterBytes.length + deviceBytes.length);
  assert.equal(late.capacityRemaining, 0);
  assert.deepEqual(late.selection.sort(), [sha(deviceBytes), sha(masterBytes)].sort());
  const lateStops = stopMap(late);
  assert.equal(lateStops.get("SiteA")!.approved, true);
  assert.equal(lateStops.get("SiteA")!.release, "AlleyMaster");
  assert.equal(lateStops.get("SiteA")!.committedBytes, masterBytes.length);
  assert.equal(lateStops.get("SiteB")!.committedBytes, deviceBytes.length);
  assert.deepEqual(late.evidence.map(line => [line.route, line.cue, line.release, line.evidence, line.received]), [
    ["SiteA", "Open", "AlleyMaster", "LIC-A-OPEN", 10],
    ["SiteA", "Middle", "AlleyMaster", "LIC-A-REST", 30],
    ["SiteA", "End", "AlleyMaster", "LIC-A-REST", 30],
    ["SiteB", "Open", "AlleyDevice", "LIC-B-OPEN", 20],
  ]);
  assert.deepEqual(late.files.map(file => [file.hash, file.length, file.sources.map(s => s.release)]), [
    [sha(masterBytes), masterBytes.length, ["AlleyMaster"]],
    [sha(deviceBytes), deviceBytes.length, ["AlleyDevice"]],
  ]);
});

test("half subtitles from two releases can never be spliced into one confirmed route", async t => {
  const w = await tourWorkdir();
  t.after(w.close);
  const master = Buffer.from("splice-master-opening-only-content");
  const device = Buffer.from("splice-device-rest-content-different-size");
  await Promise.all([
    writeFile(w.get("master.mp4"), master), writeFile(w.get("device.mp4"), device),
    w.json("plan.json", {
      schema: "gazette-tour/1", package: "SplicePack", work: "CityAlley", capacity: 1024,
      devices: [{ id: "Bench", accepts: ["AlleyMaster", "AlleyDevice"] }],
      routes: [{ id: "Main", required: true, device: "Bench", subtitles: [
        { id: "Open", start: 0, stop: 10 },
        { id: "Middle", start: 10, stop: 20 },
        { id: "End", start: 20, stop: 30 },
      ] }],
    }),
    w.json("releases.json", { schema: "gazette-releases/1", work: "CityAlley", releases: [
      { id: "AlleyMaster", name: "城巷影像", file: "master.mp4", length: master.length, hash: sha(master),
        scope: [{ start: 0, stop: 30 }] },
      { id: "AlleyDevice", name: "城巷影像", file: "device.mp4", length: device.length, hash: sha(device),
        scope: [{ start: 0, stop: 30 }] },
    ] }),
    w.json("subtitles.json", { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
      { id: "M-OPEN", release: "AlleyMaster", received: 5, covers: [{ start: 0, stop: 10 }] },
      { id: "D-REST", release: "AlleyDevice", received: 5, covers: [{ start: 10, stop: 30 }] },
    ] }),
  ]);
  const pending = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 40);
  assert.equal(pending.packageState, "required_route_pending");
  assert.equal(pending.bytes, 0);
  assert.deepEqual(pending.selection, []);
  assert.equal(pending.evidence.length, 0);
  const main = pending.routes[0];
  assert.equal(main.approved, false);
  assert.equal(main.reason, "missing_subtitle_evidence");
  const byRelease = new Map(main.candidates.map(candidate => [candidate.release, candidate]));
  assert.deepEqual(byRelease.get("AlleyMaster")!.cues.map(c => [c.id, c.evidence]), [
    ["Open", "M-OPEN"], ["Middle", null], ["End", null],
  ]);
  assert.deepEqual(byRelease.get("AlleyDevice")!.cues.map(c => [c.id, c.evidence]), [
    ["Open", null], ["Middle", "D-REST"], ["End", "D-REST"],
  ]);

  // The late evidence completes the SAME release that the queued file binds.
  await w.json("subtitles.json", { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
    { id: "M-OPEN", release: "AlleyMaster", received: 5, covers: [{ start: 0, stop: 10 }] },
    { id: "M-REST", release: "AlleyMaster", received: 45, covers: [{ start: 10, stop: 30 }] },
    { id: "D-REST", release: "AlleyDevice", received: 5, covers: [{ start: 10, stop: 30 }] },
  ] });
  const ready = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 45);
  assert.equal(ready.packageState, "ready");
  assert.equal(ready.routes[0].release, "AlleyMaster");
  assert.deepEqual(ready.evidence.map(line => [line.cue, line.evidence, line.release]), [
    ["Open", "M-OPEN", "AlleyMaster"],
    ["Middle", "M-REST", "AlleyMaster"],
    ["End", "M-REST", "AlleyMaster"],
  ]);

  // A late delivery bound to the other release can never feed the Master file.
  await w.json("plan.json", {
    schema: "gazette-tour/1", package: "SplicePack", work: "CityAlley", capacity: 1024,
    devices: [{ id: "ClientA", accepts: ["AlleyMaster"] }],
    routes: [{ id: "Main", required: true, device: "ClientA", subtitles: [
      { id: "Open", start: 0, stop: 10 },
      { id: "Middle", start: 10, stop: 20 },
      { id: "End", start: 20, stop: 30 },
    ] }],
  });
  await w.json("subtitles.json", { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
    { id: "M-OPEN", release: "AlleyMaster", received: 5, covers: [{ start: 0, stop: 10 }] },
    { id: "D-LATE-REST", release: "AlleyDevice", received: 50, covers: [{ start: 10, stop: 30 }] },
  ] });
  const misbound = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 60);
  assert.equal(misbound.routes[0].approved, false);
  const masterCandidate = misbound.routes[0].candidates[0];
  assert.deepEqual(masterCandidate.cues.slice(1).map(c => c.evidenceIds), [[], []]);
  assert.ok(misbound.routes[0].unresolved.some(row =>
    row.reason === "subtitle_not_authorized" && row.cue === "Middle" && row.release === "AlleyMaster"));
});

test("identical content is charged once while same-named incompatible versions stay distinct", async t => {
  const w = await tourWorkdir();
  t.after(w.close);
  const same = Buffer.from("identical-release-content-bytes-0000000001");
  const other = Buffer.from("different-audited-version-content-bytes-0000000002-longer");
  await Promise.all([
    writeFile(w.get("same-a.bin"), same),
    writeFile(w.get("same-b.bin"), same),
    writeFile(w.get("other.bin"), other),
    w.json("releases.json", { schema: "gazette-releases/1", work: "CityAlley", releases: [
      { id: "DupOne", name: "城巷影像", file: "same-a.bin", length: same.length, hash: sha(same),
        scope: [{ start: 0, stop: 10 }], audit: "Audit-A" },
      { id: "DupTwo", name: "城巷影像", file: "same-b.bin", length: same.length, hash: sha(same),
        scope: [{ start: 0, stop: 10 }], audit: "Audit-B" },
      { id: "Other", name: "城巷影像", file: "other.bin", length: other.length, hash: sha(other),
        scope: [{ start: 0, stop: 10 }], audit: "Audit-C" },
    ] }),
    w.json("subtitles.json", { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
      { id: "E1", release: "DupOne", received: 1, covers: [{ start: 0, stop: 10 }] },
      { id: "E2", release: "DupTwo", received: 1, covers: [{ start: 0, stop: 10 }] },
      { id: "E3", release: "Other", received: 1, covers: [{ start: 0, stop: 10 }] },
    ] }),
  ]);
  const plan = (capacity: number) => ({
    schema: "gazette-tour/1", package: "DedupPack", work: "CityAlley", capacity,
    devices: [
      { id: "D1", accepts: ["DupOne"] }, { id: "D2", accepts: ["DupTwo"] }, { id: "D3", accepts: ["Other"] },
    ],
    routes: [
      { id: "R1", required: true, device: "D1", subtitles: [{ id: "C", start: 0, stop: 10 }] },
      { id: "R2", required: true, device: "D2", subtitles: [{ id: "C", start: 0, stop: 10 }] },
      { id: "R3", required: true, device: "D3", subtitles: [{ id: "C", start: 0, stop: 10 }] },
    ],
  });

  await w.json("plan.json", plan(same.length));
  const tight = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 10);
  assert.equal(tight.packageState, "required_route_pending");
  assert.equal(tight.bytes, same.length);
  assert.equal(tight.files.length, 1);
  assert.equal(tight.files[0].hash, sha(same));
  assert.deepEqual(tight.files[0].routes, ["R1", "R2"]);
  assert.deepEqual(tight.files[0].sources.map(s => s.release).sort(), ["DupOne", "DupTwo"]);
  const tightStops = stopMap(tight);
  assert.equal(tightStops.get("R1")!.committedBytes, same.length);
  assert.equal(tightStops.get("R2")!.committedBytes, 0);
  assert.equal(tightStops.get("R2")!.approved, true);
  assert.equal(tightStops.get("R3")!.reason, "byte_budget");
  assert.equal(tightStops.get("R3")!.unresolved[0].neededBytes, other.length);

  await w.json("plan.json", plan(same.length + other.length));
  const fit = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 10);
  assert.equal(fit.packageState, "ready");
  assert.equal(fit.bytes, same.length + other.length);
  assert.equal(fit.capacityRemaining, 0);
  assert.equal(fit.files.length, 2);
  assert.deepEqual(fit.selection.sort(), [sha(other), sha(same)].sort());
  const sameFile = fit.files.find(file => file.hash === sha(same))!;
  const otherFile = fit.files.find(file => file.hash === sha(other))!;
  assert.equal(sameFile.length, same.length);
  assert.equal(otherFile.length, other.length);

  // A declared digest that does not match the measured bytes disqualifies the release.
  await writeFile(w.get("other.bin"), Buffer.alloc(other.length, 99));
  const tampered = await tourDisk(w.get("plan.json"), w.get("releases.json"), w.get("subtitles.json"), 10);
  assert.equal(stopMap(tampered).get("R3")!.reason, "file_unverified");
  assert.equal(tampered.files.some(file => file.hash === sha(other)), false);
});

test("tour archives replay chronologically, refuse collisions, and detect changed files", async t => {
  const w = await canonicalFixture();
  t.after(w.close);
  const input = w.paths;
  const earlyOut = w.get("tour-early.json");
  const lateOut = w.get("tour-late.json");
  const early = await issueTour(input, 25, earlyOut);
  const late = await issueTour(input, 40, lateOut);
  assert.equal((await verifyTour(input, earlyOut)).checksum, early.checksum);
  assert.equal((await verifyTour(input, lateOut)).checksum, late.checksum);
  const earlyRecord = JSON.parse(await readFile(earlyOut, "utf8"));
  assert.equal(earlyRecord.schema, "gazette-tour-archive/1");
  assert.equal(earlyRecord.tour.packageState, "required_route_pending");
  assert.equal(late.tour.packageState, "ready");

  const diff = await compareTours(earlyOut, lateOut);
  assert.equal(diff.package, "Pack-2026-12");
  assert.deepEqual(diff.files.added, [sha(masterBytes)]);
  assert.deepEqual(diff.files.released, []);
  assert.deepEqual(diff.updates.map(row => [row.id, row.before?.reason, row.after?.reason]), [
    ["SiteA", "missing_subtitle_evidence", "ready"],
  ]);
  await assert.rejects(compareTours(lateOut, earlyOut), /chronological/);

  const before = await readFile(lateOut);
  await assert.rejects(issueTour(input, 40, lateOut), /EEXIST/);
  assert.deepEqual(await readFile(lateOut), before);

  await writeFile(w.get("master.mp4"), Buffer.alloc(masterBytes.length, 7));
  await assert.rejects(verifyTour(input, lateOut), /tour has changed/);
});

test("malformed tour documents are rejected at the corresponding input", async t => {
  const w = await canonicalFixture();
  t.after(w.close);
  const validPlan = () => canonicalPlan(masterBytes.length + deviceBytes.length);
  const read = () => tourDisk(w.paths.plan, w.paths.releases, w.paths.subtitles, 40);
  await assert.doesNotReject(read);

  await w.json("plan.json", { ...validPlan(), schema: "gazette-tour/2" });
  await assert.rejects(read, /invalid tour plan version/);
  await w.json("plan.json", { ...validPlan(), surprise: true });
  await assert.rejects(read, /unknown tour plan field surprise/);
  const badDevice = validPlan();
  badDevice.routes[0] = { ...badDevice.routes[0], device: "Ghost" };
  await w.json("plan.json", badDevice);
  await assert.rejects(read, /unknown device/);
  const badAccept = validPlan();
  badAccept.devices[0] = { id: "ClientA", accepts: ["GhostRelease"] };
  await w.json("plan.json", badAccept);
  await assert.rejects(read, /accepts unknown release GhostRelease/);
  const badCue = validPlan();
  badCue.routes[0].subtitles[0] = { id: "Open", start: 12, stop: 10 };
  await w.json("plan.json", badCue);
  await assert.rejects(read, /subtitle Open end/);
  await w.json("plan.json", validPlan());

  await w.json("releases.json", { ...canonicalReleases(), work: "OtherWork" });
  await assert.rejects(read, /different works/);
  await w.json("releases.json", {
    schema: "gazette-releases/1", work: "CityAlley", releases: [
      { ...canonicalReleases().releases[0], file: "../escape.mp4" },
    ],
  });
  await assert.rejects(read, /invalid release path/);
  await w.json("releases.json", canonicalReleases());

  await w.json("subtitles.json", { ...completeSubtitles(), work: "OtherWork" });
  await assert.rejects(read, /different works/);
  await w.json("subtitles.json", {
    schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
      { id: "Empty", release: "AlleyMaster", received: 1, covers: [] },
    ],
  });
  await assert.rejects(read, /needs authorized subtitle ranges/);
});

test("conflicting re-deliveries of one evidence id are quarantined", async t => {
  const w = await canonicalFixture();
  t.after(w.close);
  await w.json("subtitles.json", { schema: "gazette-subtitles/1", work: "CityAlley", deliveries: [
    ...completeSubtitles().deliveries,
    { id: "LIC-A-OPEN", release: "AlleyMaster", received: 12, covers: [{ start: 0, stop: 5 }] },
  ] });
  const result = await tourDisk(w.paths.plan, w.paths.releases, w.paths.subtitles, 40);
  assert.deepEqual(result.conflicts, [{ id: "LIC-A-OPEN", reason: "conflicting_delivery",
    releases: ["AlleyMaster"] }]);
  assert.equal(result.packageState, "required_route_pending");
  const siteA = result.routes.find(stop => stop.id === "SiteA")!;
  assert.equal(siteA.approved, false);
  const master = siteA.candidates[0];
  assert.deepEqual(master.cues[0].evidenceIds, []);
});

test("entry point accepts object form, reordered paths, and the kebab module alias", async t => {
  const w = await canonicalFixture();
  t.after(w.close);
  const { plan, releases, subtitles } = w.paths;
  const objectForm = await tourDisk({ plan, releases, subtitles }, 40);
  assert.equal(objectForm.packageState, "ready");
  const reordered = await tourDisk(subtitles, plan, releases, 40);
  assert.deepEqual(reordered.selection, objectForm.selection);
  assert.equal(reordered.evidence.length, objectForm.evidence.length);
  const singleObject = await tourDisk({ plan, releases, subtitles, cutoff: 40 });
  assert.equal(singleObject.packageState, "ready");
  const shimResult = await tourDiskShim(plan, releases, subtitles, 40);
  assert.equal(shimResult.packageState, "ready");
  await assert.rejects(tourDisk(plan, releases), /cutoff/);
});
