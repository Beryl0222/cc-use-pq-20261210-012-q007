import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { digest } from "./archive.js";
import { coverage, fields, identifier, integer, order, rows, windows, type Window } from "./catalogue.js";
import { jsonInput } from "./inputs.js";

export const TOUR_PLAN_SCHEMA = "gazette-tour/1";
export const RELEASES_SCHEMA = "gazette-releases/1";
export const SUBTITLES_SCHEMA = "gazette-subtitles/1";
export const TOUR_RESULT_SCHEMA = "gazette-tour-plan/1";
export const TOUR_ARCHIVE_SCHEMA = "gazette-tour-archive/1";

const CAPACITY_MAX = 512 * 1024 * 1024;
const FILE_MAX = 512 * 1024 * 1024;
const TIMELINE_MAX = 1_000_000_000;

export interface Cue extends Window {
  id: string;
}
export interface DeviceCondition {
  id: string;
  accepts: string[];
}
export interface TourRoute {
  id: string;
  required: boolean;
  device: string;
  subtitles: Cue[];
}
export interface TourPlan {
  schema: typeof TOUR_PLAN_SCHEMA;
  package: string;
  work: string;
  capacity: number;
  devices: DeviceCondition[];
  routes: TourRoute[];
}
export interface ReleaseForm {
  id: string;
  name: string;
  file: string;
  length: number;
  hash: string;
  scope: Window[];
  audit?: string;
}
export interface ReleaseCatalog {
  schema: typeof RELEASES_SCHEMA;
  work: string;
  releases: ReleaseForm[];
}
export interface SubtitleDelivery {
  id: string;
  release: string;
  received: number;
  covers: Window[];
}
export interface SubtitlePack {
  schema: typeof SUBTITLES_SCHEMA;
  work: string;
  deliveries: SubtitleDelivery[];
}

export type FileState = "verified" | "file_missing" | "not_regular" | "length_mismatch" | "digest_mismatch";
export type GroupState = "complete" | "partial" | "none";
export type CueState = "authorized" | "missing";
export type RouteReason = "ready" | "file_unverified" | "programme_scope"
  | "missing_subtitle_evidence" | "byte_budget";

export interface CueDecision extends Cue {
  state: CueState;
  evidence: string | null;
  evidenceReceived: number | null;
  evidenceIds: string[];
}
export interface ScopeIssue {
  cue: string;
  gaps: Window[];
}
export interface Candidate {
  release: string;
  name: string;
  audit?: string;
  fileState: FileState;
  hash: string | null;
  length: number;
  scopeCovered: boolean;
  scopeIssues: ScopeIssue[];
  groupState: GroupState;
  cues: CueDecision[];
  evidence: string[];
}
export interface Unresolved {
  reason: string;
  cue?: string;
  release?: string;
  neededBytes?: number;
  remaining?: number;
  gaps?: ScopeIssue[];
}
export interface TourStop {
  id: string;
  required: boolean;
  device: string;
  approved: boolean;
  reason: RouteReason;
  release: string | null;
  committedBytes: number;
  requirements: Cue[];
  candidates: Candidate[];
  unresolved: Unresolved[];
}
export interface ManifestSource {
  release: string;
  file: string;
  name: string;
}
export interface ManifestFile {
  hash: string;
  length: number;
  routes: string[];
  sources: ManifestSource[];
}
export interface EvidenceLine {
  route: string;
  cue: string;
  start: number;
  stop: number;
  release: string;
  evidence: string;
  received: number;
}
export interface EvidenceConflict {
  id: string;
  reason: "conflicting_delivery";
  releases: string[];
}
export interface OrphanEvidence {
  id: string;
  release: string;
  received: number;
}
export interface TourResult {
  schema: typeof TOUR_RESULT_SCHEMA;
  package: string;
  work: string;
  cutoff: number;
  planDigest: string;
  releasesDigest: string;
  subtitlesDigest: string;
  capacity: number;
  bytes: number;
  capacityRemaining: number;
  packageState: "ready" | "required_route_pending";
  files: ManifestFile[];
  selection: string[];
  evidence: EvidenceLine[];
  routes: TourStop[];
  conflicts: EvidenceConflict[];
  orphanEvidence: OrphanEvidence[];
}

function digestHex(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid " + field + " digest");
  return value;
}

function localPath(value: unknown, label: string) {
  if (typeof value !== "string" || isAbsolute(value) || value.includes("\0") ||
      value.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
    throw new Error("invalid " + label + " path");
  }
  return value;
}

function releaseName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") ||
      Buffer.byteLength(value, "utf8") > 128) throw new Error("invalid release name");
  return value;
}

function readWindow(value: unknown, context: string): Window {
  const row = fields(value, ["start", "stop"], context);
  const start = integer(row.start, context + " start", 0, TIMELINE_MAX);
  const stop = integer(row.stop, context + " end", start + 1, TIMELINE_MAX + 1);
  return { start, stop };
}

export function parseTourPlan(raw: unknown): TourPlan {
  const data = fields(raw, ["schema", "package", "work", "capacity", "devices", "routes"], "tour plan");
  if (data.schema !== TOUR_PLAN_SCHEMA) throw new Error("invalid tour plan version");
  const pkg = identifier(data.package, "package");
  const work = identifier(data.work, "work");
  const capacity = integer(data.capacity, "disk capacity", 0, CAPACITY_MAX);
  const devices = rows(data.devices, 400, rawDevice => {
    const device = fields(rawDevice, ["id", "accepts"], "device condition");
    const id = identifier(device.id, "device");
    const accepts = rows(device.accepts, 200, value => identifier(value, "accepted release"));
    if (!accepts.length || new Set(accepts).size !== accepts.length) throw new Error("invalid device accepts");
    return { id, accepts };
  });
  if (!devices.length || new Set(devices.map(item => item.id)).size !== devices.length) {
    throw new Error("invalid device conditions");
  }
  const deviceIds = new Set(devices.map(item => item.id));
  const routes = rows(data.routes, 800, rawRoute => {
    const route = fields(rawRoute, ["id", "required", "device", "subtitles"], "tour route");
    const id = identifier(route.id, "route");
    if (typeof route.required !== "boolean") throw new Error("invalid route required flag");
    const device = identifier(route.device, "device");
    if (!deviceIds.has(device)) throw new Error("route references an unknown device");
    const subtitles = rows(route.subtitles, 2000, rawCue => {
      const cue = fields(rawCue, ["id", "start", "stop"], "required subtitle");
      const cueId = identifier(cue.id, "subtitle");
      const start = integer(cue.start, "subtitle " + cueId + " start", 0, TIMELINE_MAX);
      const stop = integer(cue.stop, "subtitle " + cueId + " end", start + 1, TIMELINE_MAX + 1);
      return { id: cueId, start, stop };
    });
    if (!subtitles.length || new Set(subtitles.map(cue => cue.id)).size !== subtitles.length) {
      throw new Error("route needs unique required subtitles");
    }
    return { id, required: route.required, device, subtitles };
  });
  if (!routes.length || new Set(routes.map(route => route.id)).size !== routes.length) {
    throw new Error("invalid tour routes");
  }
  return { schema: TOUR_PLAN_SCHEMA, package: pkg, work, capacity, devices, routes };
}

export function parseReleaseCatalog(raw: unknown): ReleaseCatalog {
  const data = fields(raw, ["schema", "work", "releases"], "release catalogue");
  if (data.schema !== RELEASES_SCHEMA) throw new Error("invalid release catalogue version");
  const work = identifier(data.work, "work");
  const releases = rows(data.releases, 4000, rawRelease => {
    const release = fields(rawRelease, ["id", "name", "file", "length", "hash", "scope", "audit"], "release form");
    const id = identifier(release.id, "release");
    const scope = windows(rows(release.scope, 2000, value => readWindow(value, "release scope")));
    if (!scope.length) throw new Error("release needs a discourse scope");
    return {
      id, name: releaseName(release.name), file: localPath(release.file, "release"),
      length: integer(release.length, "release length", 0, FILE_MAX),
      hash: digestHex(release.hash, "release"), scope,
      ...(release.audit === undefined ? {} : { audit: releaseName(release.audit) }),
    };
  });
  if (!releases.length || new Set(releases.map(item => item.id)).size !== releases.length) {
    throw new Error("invalid release catalogue");
  }
  return { schema: RELEASES_SCHEMA, work, releases };
}

export function parseSubtitlePack(raw: unknown): SubtitlePack {
  const data = fields(raw, ["schema", "work", "deliveries"], "subtitle approval pack");
  if (data.schema !== SUBTITLES_SCHEMA) throw new Error("invalid subtitle pack version");
  const work = identifier(data.work, "work");
  const deliveries = rows(data.deliveries, 20_000, rawDelivery => {
    const delivery = fields(rawDelivery, ["id", "release", "received", "covers"], "subtitle delivery");
    const id = identifier(delivery.id, "evidence");
    const release = identifier(delivery.release, "bound release");
    const received = integer(delivery.received, "delivery receipt");
    const covers = windows(rows(delivery.covers, 2000, value => readWindow(value, "subtitle cover")));
    if (!covers.length) throw new Error("delivery needs authorized subtitle ranges");
    return { id, release, received, covers };
  });
  return { schema: SUBTITLES_SCHEMA, work, deliveries };
}

interface Measurement {
  state: "verified";
  hash: string;
}
interface MeasurementFailure {
  state: Exclude<FileState, "verified">;
}

async function measureRelease(root: string, release: ReleaseForm): Promise<Measurement | MeasurementFailure> {
  let file: string;
  try {
    file = await realpath(resolve(root, release.file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "file_missing" };
    throw error;
  }
  const inside = relative(root, file);
  if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) {
    throw new Error("release file is outside catalogue directory");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return { state: "not_regular" };
    if (before.size !== BigInt(release.length)) return { state: "length_mismatch" };
    const hash = createHash("sha256");
    let count = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      count += chunk.length;
      if (count > release.length) return { state: "length_mismatch" };
      hash.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("release changed during read");
    }
    if (count !== release.length) return { state: "length_mismatch" };
    const actual = hash.digest("hex");
    return actual === release.hash ? { state: "verified", hash: actual } : { state: "digest_mismatch" };
  } finally {
    await handle.close();
  }
}

function assessCue(cue: Cue, deliveries: SubtitleDelivery[]): CueDecision {
  const covering = deliveries
    .filter(delivery => coverage(delivery.covers, cue).length === 0)
    .sort((a, b) => a.received - b.received || order(a.id, b.id));
  const primary = covering[0];
  return {
    ...cue,
    state: primary ? "authorized" : "missing",
    evidence: primary?.id ?? null,
    evidenceReceived: primary?.received ?? null,
    evidenceIds: covering.map(delivery => delivery.id),
  };
}

/** Public per-cue coverage check against one release's delivered evidence. */
export function assessCueEvidence(cue: Cue, deliveries: SubtitleDelivery[]): CueDecision {
  return assessCue(cue, deliveries);
}

function routePriority(a: TourRoute, b: TourRoute) {
  return Number(b.required) - Number(a.required) || order(a.id, b.id);
}

export interface TourInputPaths {
  plan: string;
  releases: string;
  subtitles: string;
}

export async function runTourDisk(planPath: string, releasesPath: string, subtitlesPath: string, cutoff: number): Promise<TourResult> {
  integer(cutoff, "tour cutoff");
  const plan = parseTourPlan(await jsonInput(planPath, 8 * 1024 * 1024));
  const catalog = parseReleaseCatalog(await jsonInput(releasesPath, 32 * 1024 * 1024));
  const pack = parseSubtitlePack(await jsonInput(subtitlesPath, 8 * 1024 * 1024));
  if (catalog.work !== plan.work || pack.work !== plan.work) {
    throw new Error("tour documents describe different works");
  }
  const releaseMap = new Map(catalog.releases.map(release => [release.id, release]));
  const deviceMap = new Map(plan.devices.map(device => [device.id, device]));
  for (const device of plan.devices) {
    for (const releaseId of device.accepts) {
      if (!releaseMap.has(releaseId)) throw new Error("device " + device.id + " accepts unknown release " + releaseId);
    }
  }

  // Repeated deliveries of the same evidence id must carry identical content;
  // conflicting re-deliveries are quarantined instead of being stitched together.
  const byEvidenceId = new Map<string, SubtitleDelivery[]>();
  for (const delivery of pack.deliveries) {
    const group = byEvidenceId.get(delivery.id) ?? [];
    group.push(delivery);
    byEvidenceId.set(delivery.id, group);
  }
  const conflicts: EvidenceConflict[] = [];
  const usable: SubtitleDelivery[] = [];
  for (const [id, group] of [...byEvidenceId].sort(([a], [b]) => order(a, b))) {
    if (new Set(group.map(delivery => digest(delivery))).size > 1) {
      conflicts.push({ id, reason: "conflicting_delivery",
        releases: [...new Set(group.map(delivery => delivery.release))].sort(order) });
      continue;
    }
    usable.push(group[0]);
  }
  const orphanEvidence: OrphanEvidence[] = usable
    .filter(delivery => !releaseMap.has(delivery.release))
    .map(delivery => ({ id: delivery.id, release: delivery.release, received: delivery.received }))
    .sort((a, b) => order(a.id, b.id));
  const evidenceByRelease = new Map<string, SubtitleDelivery[]>();
  for (const delivery of usable.filter(item => item.received <= cutoff && releaseMap.has(item.release))) {
    const group = evidenceByRelease.get(delivery.release) ?? [];
    group.push(delivery);
    evidenceByRelease.set(delivery.release, group);
  }

  const root = await realpath(dirname(releasesPath));
  const files = new Map<string, ManifestFile>();
  const stops: TourStop[] = [];
  const evidence: EvidenceLine[] = [];
  let bytes = 0;

  for (const route of plan.routes.slice().sort(routePriority)) {
    const device = deviceMap.get(route.device)!;
    const candidates: Candidate[] = [];
    for (const releaseId of device.accepts) {
      const release = releaseMap.get(releaseId)!;
      const measurement = await measureRelease(root, release);
      const deliveries = evidenceByRelease.get(releaseId) ?? [];
      const cues = route.subtitles.map(cue => assessCue(cue, deliveries));
      const scopeIssues: ScopeIssue[] = [];
      for (const cue of route.subtitles) {
        const gaps = coverage(release.scope, cue);
        if (gaps.length) scopeIssues.push({ cue: cue.id, gaps });
      }
      const licensed = cues.every(cue => cue.state === "authorized");
      const candidate: Candidate = {
        release: release.id, name: release.name,
        ...(release.audit === undefined ? {} : { audit: release.audit }),
        fileState: measurement.state,
        hash: measurement.state === "verified" ? measurement.hash : null,
        length: release.length,
        scopeCovered: scopeIssues.length === 0,
        scopeIssues,
        groupState: licensed ? "complete" : cues.some(cue => cue.state === "authorized") ? "partial" : "none",
        cues,
        evidence: deliveries.map(delivery => delivery.id).sort(order),
      };
      candidates.push(candidate);
    }

    const ready = candidates.filter(candidate => candidate.fileState === "verified"
      && candidate.scopeCovered && candidate.groupState === "complete");
    const fitting = ready.filter(candidate => {
      const entry = candidate.hash ? files.get(candidate.hash) : undefined;
      const added = entry ? 0 : candidate.length;
      return bytes + added <= plan.capacity;
    });
    const chosen = fitting[0] ?? null;

    if (chosen && chosen.hash) {
      const release = releaseMap.get(chosen.release)!;
      let entry = files.get(chosen.hash);
      let committed = 0;
      if (!entry) {
        entry = { hash: chosen.hash, length: chosen.length, routes: [], sources: [] };
        files.set(chosen.hash, entry);
        bytes += chosen.length;
        committed = chosen.length;
      }
      if (!entry.routes.includes(route.id)) entry.routes.push(route.id);
      if (!entry.sources.some(source => source.release === release.id)) {
        entry.sources.push({ release: release.id, file: release.file, name: release.name });
      }
      for (const cue of chosen.cues) {
        if (!cue.evidence || cue.evidenceReceived === null) {
          throw new Error("internal error: authorized cue without evidence");
        }
        evidence.push({
          route: route.id, cue: cue.id, start: cue.start, stop: cue.stop,
          release: chosen.release, evidence: cue.evidence, received: cue.evidenceReceived,
        });
      }
      stops.push({
        id: route.id, required: route.required, device: route.device, approved: true, reason: "ready",
        release: chosen.release, committedBytes: committed, requirements: route.subtitles,
        candidates, unresolved: [],
      });
      continue;
    }

    const unresolved: Unresolved[] = [];
    let reason: RouteReason;
    if (ready.length > 0) {
      // Every device-accepted release is conditionally ready; only the disk
      // capacity blocks the route, so charge the needed new bytes per candidate.
      reason = "byte_budget";
      for (const candidate of ready) {
        const entry = candidate.hash ? files.get(candidate.hash) : undefined;
        const added = entry ? 0 : candidate.length;
        unresolved.push({ reason: "byte_budget", release: candidate.release, neededBytes: added,
          remaining: plan.capacity - bytes });
      }
    } else {
      const firstVerified = candidates.find(candidate => candidate.fileState === "verified");
      if (!firstVerified) {
        reason = "file_unverified";
      } else if (!firstVerified.scopeCovered) {
        reason = "programme_scope";
      } else {
        reason = "missing_subtitle_evidence";
      }
      // Register every concrete gap so the organizer can separate complete
      // groups from pending groups without splicing across releases.
      for (const candidate of candidates) {
        if (candidate.fileState !== "verified") {
          unresolved.push({ reason: "file_" + candidate.fileState, release: candidate.release });
          continue;
        }
        if (!candidate.scopeCovered) {
          unresolved.push({ reason: "programme_scope", release: candidate.release, gaps: candidate.scopeIssues });
        }
        for (const cue of candidate.cues) {
          if (cue.state === "missing") {
            unresolved.push({ reason: "subtitle_not_authorized", cue: cue.id, release: candidate.release });
          }
        }
      }
    }
    stops.push({
      id: route.id, required: route.required, device: route.device, approved: false, reason,
      release: null, committedBytes: 0, requirements: route.subtitles, candidates, unresolved,
    });
  }

  const manifest = [...files.values()]
    .map(entry => ({
      hash: entry.hash, length: entry.length,
      routes: [...new Set(entry.routes)].sort(order),
      sources: entry.sources.slice().sort((a, b) => order(a.release, b.release)),
    }))
    .sort((a, b) => order(a.hash, b.hash));
  const packageState = stops.every(stop => stop.approved || !stop.required)
    ? "ready" : "required_route_pending";
  return {
    schema: TOUR_RESULT_SCHEMA, package: plan.package, work: plan.work, cutoff,
    planDigest: digest(plan), releasesDigest: digest(catalog), subtitlesDigest: digest(pack),
    capacity: plan.capacity, bytes, capacityRemaining: plan.capacity - bytes, packageState,
    files: manifest, selection: manifest.map(file => file.hash), evidence, routes: stops,
    conflicts, orphanEvidence,
  };
}

interface TourCallObject {
  plan?: unknown;
  releases?: unknown;
  subtitles?: unknown;
  cutoff?: unknown;
}

type DocumentRole = "plan" | "releases" | "subtitles";

async function sniffRole(path: string): Promise<DocumentRole | null> {
  try {
    const raw = await jsonInput(path, 32 * 1024 * 1024);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const keys = Object.keys(raw as Record<string, unknown>);
      if (keys.includes("routes") && keys.includes("devices")) return "plan";
      if (keys.includes("releases")) return "releases";
      if (keys.includes("deliveries")) return "subtitles";
    }
  } catch {
    // Unreadable or unfamiliar shape: fall back to the canonical positional order.
  }
  return null;
}

/**
 * Entry point accepting either the canonical positional form
 * (planPath, releasesPath, subtitlesPath, cutoff), a paths object plus cutoff,
 * or a single object carrying the paths and cutoff. When three paths are given
 * in another order the documents are identified by their structural markers.
 */
export async function tourDisk(...args: unknown[]): Promise<TourResult> {
  if (args.length >= 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])
      && typeof (args[0] as TourCallObject).plan === "string") {
    const object = args[0] as TourCallObject;
    const cutoff = typeof args[1] === "number" ? args[1]
      : typeof object.cutoff === "number" ? object.cutoff : undefined;
    if (cutoff === undefined) throw new Error("missing tour cutoff");
    return runTourDisk(object.plan as string, object.releases as string,
      object.subtitles as string, cutoff);
  }
  const paths = args.filter((value): value is string => typeof value === "string");
  const numbers = args.filter((value): value is number => typeof value === "number");
  if (paths.length !== 3 || numbers.length !== 1) {
    throw new Error("tourDisk needs plan, releases and subtitles paths plus a cutoff");
  }
  const cutoff = numbers[0];
  const roles = await Promise.all(paths.map(sniffRole));
  if (roles.every(role => role !== null) && new Set(roles).size === 3) {
    const assigned: Record<DocumentRole, string> = { plan: "", releases: "", subtitles: "" };
    paths.forEach((path, index) => { assigned[roles[index] as DocumentRole] = path; });
    return runTourDisk(assigned.plan, assigned.releases, assigned.subtitles, cutoff);
  }
  return runTourDisk(paths[0], paths[1], paths[2], cutoff);
}

// Convenience aliases for callers that name the entry point after the workflow.
export const tour = tourDisk;
export const planTour = tourDisk;
export const planTourDisk = tourDisk;
export const buildTourDisk = tourDisk;
export const assembleTourDisk = tourDisk;
export const checkTourDisk = tourDisk;
export const planDisk = tourDisk;
export const diskPlan = tourDisk;
