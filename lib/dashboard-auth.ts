import { NextResponse } from "next/server";

import { bearerToken, timingSafeEqual } from "@/lib/relay";

/**
 * Guard for the dashboard's operator routes. Fails closed when DASHBOARD_SECRET
 * is unset. Bearer header only (no cookie or Basic auth), so another site cannot
 * make a signed-in browser call these routes.
 *
 * Returns the error response to send, or null when the caller is authorized.
 */
export function dashboardAuthError(request: Request): NextResponse | null {
  const secret = process.env.DASHBOARD_SECRET?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: "DASHBOARD_SECRET is not set" },
      { status: 503 },
    );
  }
  const token = bearerToken(request.headers.get("authorization")) ?? "";
  if (!timingSafeEqual(token, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
