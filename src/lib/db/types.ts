import type { LookbookRenderMeta } from "../../types";

export interface LookbookEntry {
  id: string;
  signatureHash: string | null;
  semanticKey: string;
  filePath: string;
  title: string;
  garmentIds: string[];
  createdAt?: string | null;
  renderMeta?: LookbookRenderMeta | null;
}
