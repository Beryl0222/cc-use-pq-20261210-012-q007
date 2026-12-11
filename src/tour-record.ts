import { digest, writeNew } from "./archive.js";
import { fields, identifier, integer, order, rows, type Window } from "./catalogue.js";
import { jsonInput } from "./inputs.js";
import {
  TOUR_ARCHIVE_SCHEMA,
  TOUR_RESULT_SCHEMA,
  tourDisk,
  type Candidate,
  type CueDecision,
  type EvidenceConflict,
  type EvidenceLine,
  type ManifestFile,
  type OrphanEvidence,
  type TourInputPaths,
  type TourResult,
  type TourStop,
  type Unresolved,
} from "./tour.js";

function collect(input: TourInputPaths, cutoff: number) {
  return tourDisk(input.plan, input.releases, input.subtitles, cutoff);
}

type Selection = TourResult;

function fingerprint(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("invalid " + name + " digest");
  }
  return value;
}

function validateWindow(value: unknown, context: string): Window {
  const row = fields(value, ["start", "stop"], context);
  return {
    start: integer(row.start, context + " start", 0, 1_000_000_000),
    stop: integer(row.stop, context + " end", 1, 1_000_000_001),
  };
}

function validateCue(value: unknown): CueDecision {
  const row = fields(value, ["id", "start", "stop", "state", "evidence", "evidenceReceived", "evidenceIds"],
    "subtitle decision");
  const id = identifier(row.id, "subtitle");
  const start = integer(row.start, "subtitle start", 0, 1_000_000_000);
  const stop = integer(row.stop, "subtitle end", start + 1, 1_000_000_001);
  if (row.state !== "authorized" && row.state !== "missing") throw new Error("invalid subtitle state");
  const state = row.state;
  const evidence = row.evidence === null ? null : identifier(row.evidence, "evidence");
  const evidenceReceived = row.evidenceReceived === null
    ? null : integer(row.evidenceReceived, "evidence receipt");
  const evidenceIds = rows(row.evidenceIds, 200, item => identifier(item, "evidence"));
  if (state === "authorized" ? evidence === null || evidenceReceived === null
      : evidence !== null || evidenceReceived !== null || evidenceIds.length !== 0) {
    throw new Error("subtitle decision is inconsistent");
  }
  return { id, start, stop, state, evidence, evidenceReceived, evidenceIds };
}

function validateCandidate(value: unknown): Candidate {
  const row = fields(value, ["release", "name", "audit", "fileState", "hash", "length",
    "scopeCovered", "scopeIssues", "groupState", "cues", "evidence"], "release candidate");
  const release = identifier(row.release, "release");
  if (typeof row.name !== "string" || !row.name.trim()) throw new Error("invalid release name");
  if (row.audit !== undefined && (typeof row.audit !== "string" || !row.audit.trim())) {
    throw new Error("invalid release audit label");
  }
  if (typeof row.fileState !== "string") throw new Error("invalid file state");
  const hash = row.hash === null ? null : fingerprint(row.hash, "release content");
  const length = integer(row.length, "release length", 0, 512 * 1024 * 1024);
  if (typeof row.scopeCovered !== "boolean") throw new Error("invalid scope flag");
  const scopeIssues = rows(row.scopeIssues, 2000, raw => {
    const issue = fields(raw, ["cue", "gaps"], "scope issue");
    return { cue: identifier(issue.cue, "cue"), gaps: rows(issue.gaps, 2000, gap => validateWindow(gap, "scope gap")) };
  });
  if (row.groupState !== "complete" && row.groupState !== "partial" && row.groupState !== "none") {
    throw new Error("invalid subtitle group state");
  }
  const cues = rows(row.cues, 2000, validateCue);
  const evidence = rows(row.evidence, 2000, item => identifier(item, "evidence"));
  if (row.scopeCovered !== (scopeIssues.length === 0)) throw new Error("invalid scope coverage");
  if (row.groupState === "complete" && cues.some(cue => cue.state !== "authorized")) {
    throw new Error("complete group has missing cues");
  }
  return {
    release, name: row.name,
    ...(row.audit === undefined ? {} : { audit: row.audit }),
    fileState: row.fileState as Candidate["fileState"], hash, length,
    scopeCovered: row.scopeCovered, scopeIssues, groupState: row.groupState, cues, evidence,
  };
}

function validateUnresolved(value: unknown): Unresolved {
  const row = fields(value, ["reason", "cue", "release", "neededBytes", "remaining", "gaps"],
    "route unresolved");
  const reason = identifier(row.reason, "resolution");
  return {
    reason,
    ...(row.cue === undefined ? {} : { cue: identifier(row.cue, "cue") }),
    ...(row.release === undefined ? {} : { release: identifier(row.release, "release") }),
    ...(row.neededBytes === undefined ? {} : { neededBytes: integer(row.neededBytes, "needed bytes", 0) }),
    ...(row.remaining === undefined ? {} : { remaining: integer(row.remaining, "remaining capacity", 0) }),
    ...(row.gaps === undefined ? {} : { gaps: rows(row.gaps, 2000, raw => {
      const issue = fields(raw, ["cue", "gaps"], "scope issue");
      return { cue: identifier(issue.cue, "cue"), gaps: rows(issue.gaps, 2000, gap => validateWindow(gap, "scope gap")) };
    }) }),
  };
}

function validateStop(value: unknown): TourStop {
  const row = fields(value, ["id", "required", "device", "approved", "reason", "release",
    "committedBytes", "requirements", "candidates", "unresolved"], "route decision");
  if (typeof row.required !== "boolean" || typeof row.approved !== "boolean") {
    throw new Error("invalid route decision flags");
  }
  const approved = row.approved;
  const reason = identifier(row.reason, "route disposition") as TourStop["reason"];
  const release = row.release === null ? null : identifier(row.release, "bound release");
  const committedBytes = integer(row.committedBytes, "committed bytes", 0, 512 * 1024 * 1024);
  const requirements = rows(row.requirements, 2000, raw => {
    const cue = fields(raw, ["id", "start", "stop"], "required subtitle");
    const start = integer(cue.start, "subtitle start", 0, 1_000_000_000);
    return { id: identifier(cue.id, "subtitle"), start,
      stop: integer(cue.stop, "subtitle end", start + 1, 1_000_000_001) };
  });
  const candidates = rows(row.candidates, 200, validateCandidate);
  const unresolved = rows(row.unresolved, 20_000, validateUnresolved);
  if (approved ? reason !== "ready" || unresolved.length !== 0 || release === null || committedBytes < 0
      : reason === "ready" || committedBytes !== 0 || release !== null) {
    throw new Error("route decision is inconsistent");
  }
  return {
    id: identifier(row.id, "route"), required: row.required, device: identifier(row.device, "device"),
    approved, reason, release, committedBytes, requirements, candidates, unresolved,
  };
}

function validateManifestFile(value: unknown): ManifestFile {
  const row = fields(value, ["hash", "length", "routes", "sources"], "disk file manifest");
  const hash = fingerprint(row.hash, "manifest content");
  const length = integer(row.length, "manifest length", 0, 512 * 1024 * 1024);
  const routes = rows(row.routes, 800, item => identifier(item, "route"));
  if (new Set(routes).size !== routes.length) throw new Error("duplicate manifest route");
  const sources = rows(row.sources, 200, raw => {
    const source = fields(raw, ["release", "file", "name"], "manifest source");
    return { release: identifier(source.release, "release"), file: source.file as string,
      name: source.name as string };
  });
  if (new Set(sources.map(source => source.release)).size !== sources.length) {
    throw new Error("duplicate manifest source release");
  }
  return { hash, length, routes, sources };
}

function validateEvidenceLine(value: unknown): EvidenceLine {
  const row = fields(value, ["route", "cue", "start", "stop", "release", "evidence", "received"],
    "subtitle evidence line");
  const start = integer(row.start, "subtitle start", 0, 1_000_000_000);
  return {
    route: identifier(row.route, "route"), cue: identifier(row.cue, "cue"), start,
    stop: integer(row.stop, "subtitle end", start + 1, 1_000_000_001),
    release: identifier(row.release, "release"), evidence: identifier(row.evidence, "evidence"),
    received: integer(row.received, "evidence receipt"),
  };
}

function validateConflict(value: unknown): EvidenceConflict {
  const row = fields(value, ["id", "reason", "releases"], "evidence conflict");
  if (row.reason !== "conflicting_delivery") throw new Error("invalid conflict reason");
  return { id: identifier(row.id, "evidence"), reason: "conflicting_delivery",
    releases: rows(row.releases, 200, item => identifier(item, "release")) };
}

function validateOrphan(value: unknown): OrphanEvidence {
  const row = fields(value, ["id", "release", "received"], "orphan evidence");
  return { id: identifier(row.id, "evidence"), release: identifier(row.release, "release"),
    received: integer(row.received, "delivery receipt") };
}

async function load(path: string) {
  const document = fields(await jsonInput(path, 32 * 1024 * 1024), ["schema", "checksum", "tour"],
    "tour archive");
  if (document.schema !== TOUR_ARCHIVE_SCHEMA ||
      fingerprint(document.checksum, "tour archive") !== digest(document.tour)) {
    throw new Error("invalid tour archive");
  }
  const item = fields(document.tour, [
    "schema", "package", "work", "cutoff", "planDigest", "releasesDigest", "subtitlesDigest",
    "capacity", "bytes", "capacityRemaining", "packageState", "files", "selection", "evidence",
    "routes", "conflicts", "orphanEvidence",
  ], "issued tour");
  if (item.schema !== TOUR_RESULT_SCHEMA) throw new Error("invalid tour result version");
  identifier(item.package, "package");
  identifier(item.work, "work");
  fingerprint(item.planDigest, "plan");
  fingerprint(item.releasesDigest, "releases");
  fingerprint(item.subtitlesDigest, "subtitles");
  integer(item.cutoff, "cutoff");
  const capacity = integer(item.capacity, "disk capacity", 0, 512 * 1024 * 1024);
  const used = integer(item.bytes, "disk bytes", 0, capacity);
  const remaining = integer(item.capacityRemaining, "capacity remaining", 0, capacity);
  if (remaining !== capacity - used) throw new Error("invalid capacity accounting");
  const selection = rows(item.selection, 4000, value => fingerprint(value, "selected content"));
  if (new Set(selection).size !== selection.length) throw new Error("duplicate selected content");
  const files = rows(item.files, 4000, validateManifestFile);
  if (files.reduce((sum, file) => sum + file.length, 0) !== used) throw new Error("invalid counted file bytes");
  if (JSON.stringify(selection) !== JSON.stringify(files.map(file => file.hash).sort(order))) {
    throw new Error("selection does not match manifest");
  }
  const evidence = rows(item.evidence, 20_000, validateEvidenceLine);
  const routes = rows(item.routes, 800, validateStop);
  if (new Set(routes.map(route => route.id)).size !== routes.length) throw new Error("duplicate route decisions");
  if (routes.reduce((sum, route) => sum + route.committedBytes, 0) !== used) {
    throw new Error("invalid counted route bytes");
  }
  const expectedState = routes.every(route => route.approved || !route.required)
    ? "ready" : "required_route_pending";
  if (item.packageState !== expectedState) throw new Error("invalid package state");
  if (evidence.length !== routes.filter(route => route.approved).reduce(
      (sum, route) => sum + route.requirements.length, 0)) {
    throw new Error("evidence mapping does not cover every required subtitle");
  }
  rows(item.conflicts, 1000, validateConflict);
  rows(item.orphanEvidence, 1000, validateOrphan);
  return { checksum: document.checksum as string, tour: item as unknown as Selection };
}

export async function issueTour(input: TourInputPaths, cutoff: number, output: string) {
  const tour = await collect(input, cutoff);
  const document = { schema: TOUR_ARCHIVE_SCHEMA, checksum: digest(tour), tour };
  await writeNew(output, document);
  return document;
}

export async function verifyTour(input: TourInputPaths, path: string) {
  const old = await load(path);
  if (digest(await collect(input, old.tour.cutoff)) !== old.checksum) {
    throw new Error("tour has changed");
  }
  return { verified: true, checksum: old.checksum, package: old.tour.package, state: old.tour.packageState };
}

function contentDelta(a: string[], b: string[]) {
  const first = new Set(a);
  const last = new Set(b);
  return {
    released: a.filter(hash => !last.has(hash)).sort(order),
    added: b.filter(hash => !first.has(hash)).sort(order),
  };
}

export async function compareTours(before: string, after: string) {
  const [a, b] = await Promise.all([load(before), load(after)]);
  const first = a.tour;
  const last = b.tour;
  if (first.package !== last.package || first.work !== last.work || first.cutoff > last.cutoff) {
    throw new Error("tour archives do not describe one chronological package");
  }
  const old = new Map(first.routes.map(item => [item.id, item]));
  const next = new Map(last.routes.map(item => [item.id, item]));
  const updates = [...new Set([...old.keys(), ...next.keys()])].sort(order).flatMap(id => {
    const prev = old.get(id) ?? null;
    const current = next.get(id) ?? null;
    if (digest(prev) === digest(current)) return [];
    return { id, before: prev, after: current };
  });
  return {
    package: first.package, work: first.work,
    before: { checksum: a.checksum, used: first.bytes, state: first.packageState, cutoff: first.cutoff },
    after: { checksum: b.checksum, used: last.bytes, state: last.packageState, cutoff: last.cutoff },
    files: contentDelta(first.selection, last.selection),
    evidence: { added: last.evidence.length - first.evidence.length },
    updates,
  };
}

// Aliases for command-layer callers using the disk vocabulary.
export const issueTourDisk = issueTour;
export const verifyTourDisk = verifyTour;
export const compareTourDisks = compareTours;
export const issueDisk = issueTour;
export const verifyDisk = verifyTour;
export const compareDisks = compareTours;
