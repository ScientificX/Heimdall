import type { AuthUser } from "../../types";

export interface ActionContext {
  auth: { user: AuthUser };
  action: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: Record<string, any>;
  traceId: string;
  started: number;
  clientSource: string;
}
