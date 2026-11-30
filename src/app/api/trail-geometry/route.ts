import { NextRequest, NextResponse } from "next/server";
import { TrailGeometryRequestSchema } from "@/types/travel";
import { fetchChainedCityRoute } from "@/lib/routing";

const CACHE_TTL_MS = 15 * 60_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 90;
const MAX_TRACKED_IPS = 2000;
const MAX_BODY_BYTES = 16_384;
const requestLog = new Map<string, number[]>();

function isRateLimited(clientKey: string): boolean {
  const now = Date.now();
  const timestamps = (requestLog.get(clientKey) ?? []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  if (timestamps.length >= RATE_LIMIT_MAX) {
    requestLog.set(clientKey, timestamps);
    return true;
  }
  if (!requestLog.has(clientKey) && requestLog.size >= MAX_TRACKED_IPS) {
    const oldestIp = requestLog.keys().next().value;
    if (oldestIp !== undefined) requestLog.delete(oldestIp);
  }
  timestamps.push(now);
  requestLog.set(clientKey, timestamps);
  return false;
}

const geoCache = new Map<
  string,
  {
    expiresAt: number;
    data: {
      coordinates: [number, number][];
      distanceKm: number;
      durationMinutes: number;
    };
  }
>();

export async function POST(request: NextRequest) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64) ||
    request.headers.get("x-real-ip")?.trim().slice(0, 64) ||
    "local";

  if (isRateLimited(ip)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = TrailGeometryRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid stops" }, { status: 400 });
  }

  const { stops, profile } = parsed.data;
  const sig =
    profile +
    "::" +
    stops
      .map((s) => `${s.latitude.toFixed(4)},${s.longitude.toFixed(4)}`)
      .join(";");

  const cached = geoCache.get(sig);
  if (cached && Date.now() < cached.expiresAt) {
    return NextResponse.json(cached.data);
  }

  const result = await fetchChainedCityRoute(stops, profile);
  if (!result) {
    return NextResponse.json(
      { error: "Could not compute street geometry" },
      { status: 502 }
    );
  }

  if (geoCache.size > 120) {
    const first = geoCache.keys().next().value;
    if (first) geoCache.delete(first);
  }
  geoCache.set(sig, { expiresAt: Date.now() + CACHE_TTL_MS, data: result });
  return NextResponse.json(result);
}
