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
  if (process.env.HEIMDALL_SINGLE_TENANT === "1") {
    return NextResponse.next();
  }
  const { pathname, search } = req.nextUrl;
  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  const hasSessionCookie = Boolean(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  const hasCfAccessHeader = Boolean(req.headers.get("cf-access-authenticated-user-email"));
  if (!hasSessionCookie && !hasCfAccessHeader) {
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
