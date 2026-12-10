import { fastDistKm } from "@/lib/geo";
import type {
  Locale,
  RouteCityLoop,
  RouteGeometry,
  RouteOption,
  RouteSegment,
  RouteStage,
  RouteWaypoint,
  SegmentMode,
  VerifiedPlace,
} from "@/types/travel";

export interface RouteBranchSlicePayload {
  intermediateStages: RouteStage[];
  intermediatePlaces: VerifiedPlace[];
  intermediateCityLoops: RouteCityLoop[];
  segments: RouteSegment[];
}

export interface RouteBranchChoice {
  sourceAltIndex: number;
  label: string;
  viaStageNames: string[];
  distanceKm: number;
  durationMinutes: number;
  stopsCount: number;
  geometry: RouteGeometry;
  payload: RouteBranchSlicePayload;
}

export interface RouteBranchSlot {
  slotIndex: number;
  fromName: string;
  toName: string;
  fromAnchorKey: string;
  toAnchorKey: string;
  branches: RouteBranchChoice[];
}

export interface RouteBranchAnalysis {
  anchors: Array<{ key: string; name: string }>;
  /** All ordered slots (including single-choice non-divergent ones) for lossless composition */
  orderedSlots: RouteBranchSlot[];
  /** Only slots with >= 2 genuinely distinct visual branches shown in UI & map */
  slots: RouteBranchSlot[];
}

interface PartitionedOption {
  altIndex: number;
  option: RouteOption;
  stages: RouteStage[];
  stageCitySegments: RouteSegment[][];
  intercitySegmentsAfter: RouteSegment[][];
  stagePlaces: VerifiedPlace[][];
  stageCityLoop: Array<RouteCityLoop | null>;
}

function normStageKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function concatSegmentCoords(segments: RouteSegment[]): [number, number][] {
  const coords: [number, number][] = [];
  for (const seg of segments) {
    const pts = seg.geometry?.coordinates ?? [];
    if (pts.length === 0) continue;
    if (coords.length === 0) coords.push(...pts);
    else coords.push(...pts.slice(1));
  }
  return coords;
}

function sampleCoords(coords: [number, number][], maxSamples = 24): [number, number][] {
  if (coords.length <= maxSamples) return coords;
  const out: [number, number][] = [];
  for (let i = 0; i < maxSamples; i++) {
    const idx = Math.round((i / (maxSamples - 1)) * (coords.length - 1));
    out.push(coords[idx]);
  }
  return out;
}

function maxPolylineDeviationKm(
  a: [number, number][],
  b: [number, number][]
): number {
  const sa = sampleCoords(a, 24);
  const sb = sampleCoords(b, 24);
  let maxDev = 0;
  for (const pa of sa) {
    let minD = Infinity;
    for (const pb of sb) {
      const d = fastDistKm(pa[1], pa[0], pb[1], pb[0]);
      if (d < minD) minD = d;
    }
    if (minD > maxDev) maxDev = minD;
  }
  for (const pb of sb) {
    let minD = Infinity;
    for (const pa of sa) {
      const d = fastDistKm(pb[1], pb[0], pa[1], pa[0]);
      if (d < minD) minD = d;
    }
    if (minD > maxDev) maxDev = minD;
  }
  return maxDev;
}

function polylineLengthKm(coords: [number, number][]): number {
  let acc = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    acc += fastDistKm(coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
  }
  return acc;
}

function partitionOption(option: RouteOption, altIndex: number): PartitionedOption | null {
  const stages = option.stages ?? [];
  if (stages.length < 2) return null;

  const n = stages.length;
  const stageIndexById = new Map<string, number>();
  stages.forEach((st, idx) => stageIndexById.set(st.id, idx));

  const stageCitySegments: RouteSegment[][] = Array.from({ length: n }, () => []);
  const intercitySegmentsAfter: RouteSegment[][] = Array.from(
    { length: Math.max(0, n - 1) },
    () => []
  );

  let cursorStage = 0;
  for (const seg of option.segments ?? []) {
    if (seg.context === "city" && seg.stageId && stageIndexById.has(seg.stageId)) {
      const idx = stageIndexById.get(seg.stageId)!;
      stageCitySegments[idx].push(seg);
      cursorStage = idx;
      continue;
    }

    if (seg.context === "intercity") {
      let matchedIdx = Math.min(cursorStage, n - 2);
      const fromKey = normStageKey(seg.fromLabel.split("(")[0] ?? "");
      const toKey = normStageKey(seg.toLabel.split("(")[0] ?? "");
      for (let k = cursorStage; k < n - 1; k++) {
        if (
          normStageKey(stages[k].name) === fromKey &&
          normStageKey(stages[k + 1].name) === toKey
        ) {
          matchedIdx = k;
          break;
        }
      }
      intercitySegmentsAfter[matchedIdx].push(seg);
      if (matchedIdx >= cursorStage && matchedIdx + 1 < n) {
        cursorStage = matchedIdx + 1;
      }
      continue;
    }

    if (cursorStage < n - 1) {
      intercitySegmentsAfter[cursorStage].push(seg);
    }
  }

  const stagePlaces: VerifiedPlace[][] = Array.from({ length: n }, () => []);
  const placeById = new Map<string, VerifiedPlace>();
  for (const p of option.places ?? []) {
    placeById.set(p.id, p);
  }
  for (let k = 0; k < n; k++) {
    for (const pid of stages[k].placeIds) {
      const p = placeById.get(pid);
      if (p) stagePlaces[k].push(p);
    }
    if (stagePlaces[k].length === 0) {
      for (const p of option.places ?? []) {
        if (p.stageId === stages[k].id) stagePlaces[k].push(p);
      }
    }
  }

  const loopByName = new Map<string, RouteCityLoop>();
  for (const loop of option.cityLoops ?? []) {
    loopByName.set(normStageKey(loop.cityName), loop);
  }
  const stageCityLoop = stages.map((st) => loopByName.get(normStageKey(st.name)) ?? null);

  return {
    altIndex,
    option,
    stages,
    stageCitySegments,
    intercitySegmentsAfter,
    stagePlaces,
    stageCityLoop,
  };
}

function findStageIndexByAnchor(
  part: PartitionedOption,
  anchorKey: string,
  minIdx = 0
): number {
  for (let i = minIdx; i < part.stages.length; i++) {
    if (normStageKey(part.stages[i].name) === anchorKey) return i;
  }
  return -1;
}

function extractSlotSlice(
  part: PartitionedOption,
  fromAnchorKey: string,
  toAnchorKey: string
): RouteBranchSlicePayload | null {
  const fromIdx = findStageIndexByAnchor(part, fromAnchorKey, 0);
  if (fromIdx < 0) return null;
  const toIdx = findStageIndexByAnchor(part, toAnchorKey, fromIdx + 1);
  if (toIdx < 0) return null;

  const intermediateStages: RouteStage[] = [];
  const intermediatePlaces: VerifiedPlace[] = [];
  const intermediateCityLoops: RouteCityLoop[] = [];
  const segments: RouteSegment[] = [];

  for (let k = fromIdx; k < toIdx; k++) {
    segments.push(...part.intercitySegmentsAfter[k]);
    const nextIdx = k + 1;
    if (nextIdx < toIdx) {
      intermediateStages.push(part.stages[nextIdx]);
      intermediatePlaces.push(...part.stagePlaces[nextIdx]);
      const loop = part.stageCityLoop[nextIdx];
      if (loop) intermediateCityLoops.push(loop);
      segments.push(...part.stageCitySegments[nextIdx]);
    }
  }

  return {
    intermediateStages,
    intermediatePlaces,
    intermediateCityLoops,
    segments,
  };
}

function makeBranchChoice(
  sourceAltIndex: number,
  payload: RouteBranchSlicePayload,
  locale: Locale,
  fallbackOrdinal: number
): RouteBranchChoice | null {
  const coords = concatSegmentCoords(payload.segments);
  if (coords.length < 2) return null;

  // Reject any branch containing a fake 2-point straight-line intercity fallback!
  const hasFakeStraightLine = payload.segments.some(
    (s) =>
      s.context !== "city" &&
      s.distanceKm > 8 &&
      s.geometry.coordinates.length <= 2
  );
  if (hasFakeStraightLine) return null;

  const viaNames = payload.intermediateStages.map((st) => st.name);
  const label =
    viaNames.length > 0
      ? viaNames.slice(0, 2).join(" · ") +
        (viaNames.length > 2 ? ` +${viaNames.length - 2}` : "")
      : locale === "tr"
      ? fallbackOrdinal === 0
        ? "Direkt Hat"
        : `Alternatif Hat ${fallbackOrdinal + 1}`
      : fallbackOrdinal === 0
      ? "Direct Line"
      : `Alt Line ${fallbackOrdinal + 1}`;

  const distanceKm =
    Math.round(payload.segments.reduce((acc, s) => acc + s.distanceKm, 0) * 10) / 10;
  const durationMinutes = Math.round(
    payload.segments.reduce((acc, s) => acc + s.durationMinutes, 0)
  );

  return {
    sourceAltIndex,
    label,
    viaStageNames: viaNames,
    distanceKm,
    durationMinutes,
    stopsCount: payload.intermediatePlaces.length,
    geometry: { type: "LineString", coordinates: coords },
    payload,
  };
}

/**
 * Splits a branch's payload at the closest point along its intercity segments to `pinchCoord`!
 * Preserves all intermediate stages, POIs, and city loops on the exact side (before vs after) of the junction!
 */
function splitPayloadAtPoint(
  payload: RouteBranchSlicePayload,
  pinchCoord: [number, number]
): { first: RouteBranchSlicePayload; second: RouteBranchSlicePayload } | null {
  let bestSegIdx = -1;
  let bestCoordIdx = -1;
  let bestDistKm = Infinity;

  payload.segments.forEach((seg, sIdx) => {
    if (seg.context === "city") return;
    const pts = seg.geometry.coordinates;
    for (let i = 0; i < pts.length; i++) {
      const d = fastDistKm(pts[i][1], pts[i][0], pinchCoord[1], pinchCoord[0]);
      if (d < bestDistKm) {
        bestDistKm = d;
        bestSegIdx = sIdx;
        bestCoordIdx = i;
      }
    }
  });

  if (bestSegIdx < 0 || bestDistKm > 5.5) return null;

  const targetSeg = payload.segments[bestSegIdx];
  const pts = targetSeg.geometry.coordinates;
  const clampedIdx = Math.max(1, Math.min(pts.length - 2, bestCoordIdx));

  const leftCoords = pts.slice(0, clampedIdx + 1);
  const rightCoords = pts.slice(clampedIdx);
  if (leftCoords.length < 2 || rightCoords.length < 2) return null;

  const leftLen = polylineLengthKm(leftCoords);
  const rightLen = polylineLengthKm(rightCoords);
  const totalLen = Math.max(0.1, leftLen + rightLen);
  const ratio = leftLen / totalLen;

  const leftSeg: RouteSegment = {
    ...targetSeg,
    id: `${targetSeg.id}-part1`,
    distanceKm: Math.max(0.5, Math.round(targetSeg.distanceKm * ratio * 10) / 10),
    durationMinutes: Math.max(1, Math.round(targetSeg.durationMinutes * ratio)),
    geometry: { type: "LineString", coordinates: leftCoords },
  };
  const rightSeg: RouteSegment = {
    ...targetSeg,
    id: `${targetSeg.id}-part2`,
    distanceKm: Math.max(
      0.5,
      Math.round(targetSeg.distanceKm * (1 - ratio) * 10) / 10
    ),
    durationMinutes: Math.max(1, Math.round(targetSeg.durationMinutes * (1 - ratio))),
    geometry: { type: "LineString", coordinates: rightCoords },
  };

  const firstSegs = [...payload.segments.slice(0, bestSegIdx), leftSeg];
  const secondSegs = [rightSeg, ...payload.segments.slice(bestSegIdx + 1)];

  const firstCityStageIds = new Set(
    firstSegs
      .filter((s) => s.context === "city" && s.stageId)
      .map((s) => s.stageId!)
  );
  const secondCityStageIds = new Set(
    secondSegs
      .filter((s) => s.context === "city" && s.stageId)
      .map((s) => s.stageId!)
  );

  // Assign each intermediate stage (including 1-stop stages with 0 city segments) to before/after side
  const firstStages: RouteStage[] = [];
  const secondStages: RouteStage[] = [];
  for (const st of payload.intermediateStages) {
    if (firstCityStageIds.has(st.id)) {
      firstStages.push(st);
    } else if (secondCityStageIds.has(st.id)) {
      secondStages.push(st);
    } else {
      // Check proximity to first vs second segment chains
      const c1 = concatSegmentCoords(firstSegs);
      const c2 = concatSegmentCoords(secondSegs);
      const d1 = Math.min(
        ...sampleCoords(c1, 12).map((p) => fastDistKm(p[1], p[0], st.latitude, st.longitude))
      );
      const d2 = Math.min(
        ...sampleCoords(c2, 12).map((p) => fastDistKm(p[1], p[0], st.latitude, st.longitude))
      );
      if (d1 <= d2) firstStages.push(st);
      else secondStages.push(st);
    }
  }

  const firstStageIds = new Set(firstStages.map((s) => s.id));
  const firstStageNames = new Set(firstStages.map((s) => normStageKey(s.name)));

  return {
    first: {
      intermediateStages: firstStages,
      intermediatePlaces: payload.intermediatePlaces.filter(
        (p) => p.stageId && firstStageIds.has(p.stageId)
      ),
      intermediateCityLoops: payload.intermediateCityLoops.filter((l) =>
        firstStageNames.has(normStageKey(l.cityName))
      ),
      segments: firstSegs,
    },
    second: {
      intermediateStages: secondStages,
      intermediatePlaces: payload.intermediatePlaces.filter(
        (p) => !p.stageId || !firstStageIds.has(p.stageId)
      ),
      intermediateCityLoops: payload.intermediateCityLoops.filter(
        (l) => !firstStageNames.has(normStageKey(l.cityName))
      ),
      segments: secondSegs,
    },
  };
}

/**
 * Detects a true figure-8 geometric crossing / pinch junction between two diverging branches
 * (e.g. Eskilstuna -> Västerås -> [Enköping junction] -> Södertälje -> Stockholm vs
 *       Eskilstuna -> [Enköping junction] -> Uppsala -> Stockholm),
 * so the user can independently mix Part 1 (Västerås vs Direct) and Part 2 (Uppsala vs Södertälje)!
 */
function findGeometricPinchPoint(
  branchA: RouteBranchChoice,
  branchB: RouteBranchChoice
): [number, number] | null {
  const coordsA = branchA.geometry.coordinates;
  const coordsB = branchB.geometry.coordinates;
  if (coordsA.length < 16 || coordsB.length < 16) return null;

  const nA = coordsA.length;
  const nB = coordsB.length;
  const sampleCount = 44;

  // Find interior pinch point where the two roads come within < 4.5 km of each other
  // while diverging by >= 14 km BOTH before AND after the junction!
  let bestPinch: { idxA: number; idxB: number; dist: number; balance: number } | null =
    null;

  for (let sA = 7; sA <= sampleCount - 8; sA++) {
    const idxA = Math.round((sA / (sampleCount - 1)) * (nA - 1));
    const ptA = coordsA[idxA];

    let closestIdxB = -1;
    let closestD = Infinity;
    for (let sB = 6; sB <= sampleCount - 7; sB++) {
      const idxB = Math.round((sB / (sampleCount - 1)) * (nB - 1));
      const ptB = coordsB[idxB];
      const d = fastDistKm(ptA[1], ptA[0], ptB[1], ptB[0]);
      if (d < closestD) {
        closestD = d;
        closestIdxB = idxB;
      }
    }

    if (closestD > 4.5 || closestIdxB < 0) continue;

    // Must be >= 20 km from both endpoints of the slot
    const fromEndDist = fastDistKm(ptA[1], ptA[0], coordsA[0][1], coordsA[0][0]);
    const toEndDist = fastDistKm(
      ptA[1],
      ptA[0],
      coordsA[nA - 1][1],
      coordsA[nA - 1][0]
    );
    if (fromEndDist < 20 || toEndDist < 20) continue;

    const devBefore = maxPolylineDeviationKm(
      coordsA.slice(0, idxA + 1),
      coordsB.slice(0, closestIdxB + 1)
    );
    const devAfter = maxPolylineDeviationKm(
      coordsA.slice(idxA),
      coordsB.slice(closestIdxB)
    );

    if (devBefore >= 14 && devAfter >= 14) {
      const balance = Math.min(devBefore, devAfter) - closestD * 2;
      if (!bestPinch || balance > bestPinch.balance) {
        bestPinch = { idxA, idxB: closestIdxB, dist: closestD, balance };
      }
    }
  }

  if (!bestPinch) return null;
  const pA = coordsA[bestPinch.idxA];
  const pB = coordsB[bestPinch.idxB];
  return [(pA[0] + pB[0]) / 2, (pA[1] + pB[1]) / 2];
}

function deduplicateBranches(
  branches: RouteBranchChoice[],
  locale: Locale
): RouteBranchChoice[] {
  const unique: RouteBranchChoice[] = [];
  for (const cand of branches) {
    const isNearDuplicate = unique.some((existing) => {
      const dev = maxPolylineDeviationKm(
        existing.geometry.coordinates,
        cand.geometry.coordinates
      );
      const distDiff = Math.abs(existing.distanceKm - cand.distanceKm);
      // Reject micro-variants that follow virtually the exact same road (e.g. Sarpsborg 9 km off E6!)
      return dev < 13 && distDiff < 18;
    });
    if (!isNearDuplicate) {
      unique.push(cand);
    }
  }

  if (unique.length >= 2 && unique.every((b) => b.viaStageNames.length === 0)) {
    unique.forEach((b, idx) => {
      b.label =
        idx === 0
          ? locale === "tr"
            ? "Ana Otoyol"
            : "Main Highway"
          : locale === "tr"
          ? `Alternatif Hat ${idx + 1}`
          : `Alt Highway ${idx + 1}`;
    });
  }

  return unique;
}

function weldSegmentsCleanly(segments: RouteSegment[]): RouteSegment[] {
  if (segments.length <= 1) return segments;
  const out: RouteSegment[] = segments.map((s) => ({
    ...s,
    geometry: {
      type: "LineString",
      coordinates: s.geometry.coordinates.map(
        (c) => [c[0], c[1]] as [number, number]
      ),
    },
  }));

  for (let i = 0; i < out.length - 1; i++) {
    const a = out[i].geometry.coordinates;
    const b = out[i + 1].geometry.coordinates;
    if (a.length < 2 || b.length < 2) continue;
    const endA = a[a.length - 1];
    const startB = b[0];
    if (endA[0] !== startB[0] || endA[1] !== startB[1]) {
      const gapKm = fastDistKm(endA[1], endA[0], startB[1], startB[0]);
      if (gapKm < 14) {
        b[0] = [endA[0], endA[1]];
      }
    }
  }
  return out;
}

/**
 * Analyzes all drive alternatives to detect shared anchor cities AND geometric figure-8
 * pinch junctions so the user can independently mix-and-match every diverging loop!
 */
export function analyzeRouteBranches(
  alternatives: RouteOption[],
  locale: Locale,
  referenceAltIndex = 0
): RouteBranchAnalysis | null {
  const partitioned: PartitionedOption[] = [];
  alternatives.forEach((opt, idx) => {
    if (opt.travelMode !== "drive") return;
    const p = partitionOption(opt, idx);
    if (p) partitioned.push(p);
  });

  if (partitioned.length < 2) return null;

  const refPart =
    partitioned.find((p) => p.altIndex === referenceAltIndex) ?? partitioned[0];

  const refOriginKey = normStageKey(refPart.stages[0].name);
  const refDestKey = normStageKey(refPart.stages[refPart.stages.length - 1].name);

  const compatible = partitioned.filter(
    (p) =>
      normStageKey(p.stages[0].name) === refOriginKey &&
      normStageKey(p.stages[p.stages.length - 1].name) === refDestKey
  );
  if (compatible.length < 2) return null;

  const anchors: Array<{ key: string; name: string }> = [];
  const cursors = compatible.map(() => 0);

  for (let i = 0; i < refPart.stages.length; i++) {
    const st = refPart.stages[i];
    const key = normStageKey(st.name);
    const isEnd = i === 0 || i === refPart.stages.length - 1;
    const positions = compatible.map((p, pIdx) =>
      findStageIndexByAnchor(p, key, cursors[pIdx])
    );
    const presentCount = positions.filter((pos) => pos >= 0).length;

    if (isEnd || presentCount >= 2) {
      anchors.push({ key, name: st.name });
      for (let pIdx = 0; pIdx < compatible.length; pIdx++) {
        if (positions[pIdx] >= 0) cursors[pIdx] = positions[pIdx] + 1;
      }
    }
  }

  if (anchors.length < 2) return null;

  const orderedSlots: RouteBranchSlot[] = [];
  let nextSlotIdx = 0;

  for (let aIdx = 0; aIdx < anchors.length - 1; aIdx++) {
    const fromA = anchors[aIdx];
    const toA = anchors[aIdx + 1];

    const rawBranches: RouteBranchChoice[] = [];
    for (const part of compatible) {
      const slice = extractSlotSlice(part, fromA.key, toA.key);
      if (!slice || slice.segments.length === 0) continue;
      const choice = makeBranchChoice(
        part.altIndex,
        slice,
        locale,
        rawBranches.length
      );
      if (choice) rawBranches.push(choice);
    }

    const deduped = deduplicateBranches(rawBranches, locale);

    // Check if the first two diverging branches form a figure-8 crossing (e.g. Eskilstuna -> Stockholm)
    if (deduped.length >= 2) {
      const pinch = findGeometricPinchPoint(deduped[0], deduped[1]);
      if (pinch) {
        const part1Branches: RouteBranchChoice[] = [];
        const part2Branches: RouteBranchChoice[] = [];
        let splitValid = true;

        for (const b of deduped) {
          const split = splitPayloadAtPoint(b.payload, pinch);
          if (!split) {
            if (b.sourceAltIndex === refPart.altIndex) splitValid = false;
            continue;
          }
          const c1 = makeBranchChoice(
            b.sourceAltIndex,
            split.first,
            locale,
            part1Branches.length
          );
          const c2 = makeBranchChoice(
            b.sourceAltIndex,
            split.second,
            locale,
            part2Branches.length
          );
          if (c1 && c2) {
            part1Branches.push(c1);
            part2Branches.push(c2);
          }
        }

        const dedup1 = deduplicateBranches(part1Branches, locale);
        const dedup2 = deduplicateBranches(part2Branches, locale);

        if (splitValid && dedup1.length >= 2 && dedup2.length >= 2) {
          const midLabel = locale === "tr" ? "Kavşak" : "Junction";
          orderedSlots.push({
            slotIndex: nextSlotIdx++,
            fromName: fromA.name,
            toName: `${midLabel} (${toA.name} yönü)`,
            fromAnchorKey: fromA.key,
            toAnchorKey: "",
            branches: dedup1,
          });
          orderedSlots.push({
            slotIndex: nextSlotIdx++,
            fromName: `${midLabel} (${fromA.name} yönü)`,
            toName: toA.name,
            fromAnchorKey: "",
            toAnchorKey: toA.key,
            branches: dedup2,
          });
          continue;
        }
      }
    }

    orderedSlots.push({
      slotIndex: nextSlotIdx++,
      fromName: fromA.name,
      toName: toA.name,
      fromAnchorKey: fromA.key,
      toAnchorKey: toA.key,
      branches: deduped.length > 0 ? deduped : rawBranches.slice(0, 1),
    });
  }

  const divergentSlots = orderedSlots.filter((s) => s.branches.length >= 2);
  if (divergentSlots.length === 0) return null;

  return {
    anchors,
    orderedSlots,
    slots: divergentSlots,
  };
}

/**
 * Stitches a custom mixed RouteOption from per-slot branch selections (`slotIndex -> sourceAltIndex`),
 * supporting both city-anchor slots AND figure-8 geometric pinch sub-slots seamlessly!
 */
export function composeCustomRouteOption(params: {
  alternatives: RouteOption[];
  analysis: RouteBranchAnalysis;
  baseAltIndex: number;
  branchChoices: Record<number, number>;
  locale: Locale;
}): RouteOption | null {
  const { alternatives, analysis, baseAltIndex, branchChoices, locale } = params;
  const partMap = new Map<number, PartitionedOption>();
  alternatives.forEach((opt, idx) => {
    const p = partitionOption(opt, idx);
    if (p) partMap.set(idx, p);
  });

  const basePart = partMap.get(baseAltIndex) ?? partMap.values().next().value;
  if (!basePart) return null;

  const stitchedStages: RouteStage[] = [];
  const stitchedPlaces: VerifiedPlace[] = [];
  const stitchedCityLoops: RouteCityLoop[] = [];
  const stitchedSegments: RouteSegment[] = [];

  const pushAnchor = (anchorKey: string) => {
    if (!anchorKey) return;
    const baseAnchorStageIdx = findStageIndexByAnchor(basePart, anchorKey, 0);
    if (baseAnchorStageIdx < 0) return;
    stitchedStages.push({ ...basePart.stages[baseAnchorStageIdx] });
    stitchedPlaces.push(...basePart.stagePlaces[baseAnchorStageIdx]);
    const anchorLoop = basePart.stageCityLoop[baseAnchorStageIdx];
    if (anchorLoop) stitchedCityLoops.push(anchorLoop);
    stitchedSegments.push(...basePart.stageCitySegments[baseAnchorStageIdx]);
  };

  for (let i = 0; i < analysis.orderedSlots.length; i++) {
    const slot = analysis.orderedSlots[i];
    if (slot.fromAnchorKey) {
      pushAnchor(slot.fromAnchorKey);
    }

    const pickedAlt = branchChoices[slot.slotIndex] ?? baseAltIndex;
    const chosenBranch =
      slot.branches.find((b) => b.sourceAltIndex === pickedAlt) ??
      slot.branches.find((b) => b.sourceAltIndex === baseAltIndex) ??
      slot.branches[0];

    if (chosenBranch) {
      const { payload } = chosenBranch;

      // Update preceding anchor's nextIntercityLeg label if present
      if (slot.fromAnchorKey && stitchedStages.length > 0 && payload.segments.length > 0) {
        const firstIcSegs: RouteSegment[] = [];
        for (const s of payload.segments) {
          if (s.context === "intercity") firstIcSegs.push(s);
          else break;
        }
        if (firstIcSegs.length > 0) {
          const lastAnchor = stitchedStages[stitchedStages.length - 1];
          const modes: SegmentMode[] = [];
          for (const s of firstIcSegs) {
            if (!modes.includes(s.mode)) modes.push(s.mode);
          }
          lastAnchor.nextIntercityLeg = {
            fromStopName:
              stitchedPlaces[stitchedPlaces.length - 1]?.name ?? lastAnchor.name,
            toStopName:
              payload.intermediatePlaces[0]?.name ?? slot.toName,
            toStageName:
              payload.intermediateStages[0]?.name ?? slot.toName,
            distanceKm:
              Math.round(firstIcSegs.reduce((a, s) => a + s.distanceKm, 0) * 10) / 10,
            durationMinutes: Math.round(
              firstIcSegs.reduce((a, s) => a + s.durationMinutes, 0)
            ),
            modes,
          };
        }
      }

      stitchedStages.push(...payload.intermediateStages.map((st) => ({ ...st })));
      stitchedPlaces.push(...payload.intermediatePlaces);
      stitchedCityLoops.push(...payload.intermediateCityLoops);
      stitchedSegments.push(...payload.segments);
    }

    // Push final destination anchor after the very last slot
    if (i === analysis.orderedSlots.length - 1 && slot.toAnchorKey) {
      pushAnchor(slot.toAnchorKey);
    }
  }

  const weldedSegments = weldSegmentsCleanly(stitchedSegments);
  const fullCoords = concatSegmentCoords(weldedSegments);
  if (fullCoords.length < 2) return null;

  const totalCount = Math.max(1, stitchedPlaces.length);
  const renumberedPlaces: VerifiedPlace[] = stitchedPlaces.map((p, idx) => ({
    ...p,
    stopNumber: idx + 1,
    routeOrder: idx / Math.max(1, totalCount - 1),
  }));

  const intercityDistanceKm =
    Math.round(
      weldedSegments
        .filter((s) => s.context !== "city")
        .reduce((a, s) => a + s.distanceKm, 0) * 10
    ) / 10;
  const cityTourDistanceKm =
    Math.round(
      weldedSegments
        .filter((s) => s.context === "city")
        .reduce((a, s) => a + s.distanceKm, 0) * 10
    ) / 10;
  const distanceKm = Math.round((intercityDistanceKm + cityTourDistanceKm) * 10) / 10;
  const durationMinutes = Math.round(
    weldedSegments.reduce((a, s) => a + s.durationMinutes, 0)
  );
  const totalVisitMinutes = renumberedPlaces.reduce(
    (a, p) => a + (p.visitMinutes ?? 35),
    0
  );

  const modeCombo: SegmentMode[] = [];
  for (const s of weldedSegments) {
    if (!modeCombo.includes(s.mode)) modeCombo.push(s.mode);
  }

  let accDist = 0;
  const waypoints: RouteWaypoint[] = stitchedStages.map((st, idx) => {
    if (idx > 0) {
      accDist += fastDistKm(
        stitchedStages[idx - 1].latitude,
        stitchedStages[idx - 1].longitude,
        st.latitude,
        st.longitude
      );
    }
    return {
      name: st.name,
      latitude: st.latitude,
      longitude: st.longitude,
      distanceFromStartKm: Math.round(accDist),
      role: st.role,
    };
  });

  return {
    ...basePart.option,
    id: `custom-mix-${Object.entries(branchChoices)
      .map(([k, v]) => `${k}-${v}`)
      .join("_")}`,
    title:
      locale === "tr" ? "Özelleştirilmiş Karma Rota" : "Customized Mixed Route",
    modeCombo,
    distanceKm,
    durationMinutes,
    intercityDistanceKm,
    cityTourDistanceKm,
    totalVisitMinutes,
    geometry: { type: "LineString", coordinates: fullCoords },
    segments: weldedSegments,
    waypoints,
    places: renumberedPlaces,
    cityLoops: stitchedCityLoops,
    stages: stitchedStages,
  };
}
