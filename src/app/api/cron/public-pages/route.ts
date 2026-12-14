import { env } from "@/env";
import { reportOperationalError } from "@/lib/operational-error";
import { hasBearerSecret } from "@/lib/request-auth";
import { flushPublicPages } from "@/lib/warm-public-pages";

export const maxDuration = 30;

export async function POST(request: Request) {
  if (!hasBearerSecret(request.headers.get("authorization"), env.CRON_SECRET)) {
    return Response.json({ ok: false }, { status: 401 });
  }
  try {
    const claimed = await flushPublicPages(
      Date.now() + maxDuration * 1000 - 1000
    );
    return Response.json({ ok: true, claimed });
  } catch (error) {
    const errorName = reportOperationalError("public_pages", error);
    return Response.json({ error: errorName, ok: false }, { status: 503 });
  }
}
