import { NextResponse } from "next/server";

export function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "X-Heimdall-Trace-Id": traceId },
  });
}
