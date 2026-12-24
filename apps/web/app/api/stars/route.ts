import { fetchStarCount } from "@/lib/github";

/* A slow or unavailable upstream must never delay a page or its regeneration. */
export async function GET() {
  const stars = await fetchStarCount();
  return Response.json(stars, {
    headers: { "Cache-Control": stars === null ? "public, max-age=60, s-maxage=60" : "public, max-age=3600, s-maxage=3600" },
  });
}
