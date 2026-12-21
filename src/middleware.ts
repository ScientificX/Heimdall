import { NextRequest, NextResponse } from "next/server";

const SESSION_COOKIE_NAME = "heimdall_session";

function isPublicPath(pathname: string): boolean {
  if (
    pathname === "/login" ||
    pathname.startsWith("/invite/") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/placeholders/") ||
    pathname.startsWith("/favicon") ||
    pathname.startsWith("/icon") ||
    pathname === "/apple-touch-icon.png" ||
    pathname === "/manifest.json" ||
    pathname === "/robots.txt"
  ) {
    return true;
  }
  return false;
}

export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  // Edge middleware in Next.js 15.1 cannot read data/system/global_config.json via fs,
  // so fail closed on unverified cf-access-authenticated-user-email headers rather than
  // bypassing /login when trustCloudflareAccess is false. Authoritative auth is enforced in src/lib/core/auth/index.ts.
  const hasSessionCookie = Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (!hasSessionCookie) {
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = "";
    const target = `${pathname}${search}`;
    if (target && target !== "/") {
      loginUrl.searchParams.set("next", target);
    }
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
