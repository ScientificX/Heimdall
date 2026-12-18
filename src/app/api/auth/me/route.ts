import { NextRequest, NextResponse } from "next/server";
import { buildCurrentUserPayload, requireAuthUser } from "@/lib/core/auth";

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return NextResponse.json({
    ok: true,
    user: buildCurrentUserPayload(auth.user),
  });
}
