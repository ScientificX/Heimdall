import { NextRequest, NextResponse } from "next/server";
import {
  buildClearSessionCookieHeader,
  deleteSession,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
} from "@/lib/core/auth";

export async function POST(req: NextRequest) {
  const token = parseCookieHeader(req.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (token) {
    deleteSession(token);
  }
  const res = NextResponse.json({ ok: true });
  res.headers.set("Set-Cookie", buildClearSessionCookieHeader(req));
  res.headers.set("Clear-Site-Data", '"cache"');
  return res;
}
