import type { NextRequest } from "next/server";
import { handle, reply } from "../../../server/http";
import { activeUsers } from "../../../server/leads";
import { requireSession } from "../../../server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Active users as { id, name, role }. Password hashes never leave the store layer.
export function GET(request: NextRequest) {
  return handle(async () => {
    await requireSession(request);
    return reply({ users: await activeUsers() });
  });
}
