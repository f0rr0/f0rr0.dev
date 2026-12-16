import { PHASE_PRODUCTION_BUILD } from "next/constants";

// Static generation can wait for the connection pool's 10s timeout and
// the first query. A visitor with a warm outage snapshot only waits 1s.
export const readPublicSnapshot = async <T>(
  read: () => Promise<T>,
  timeoutMs = process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD ? 12_000 : 1000
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      // oxlint-disable-next-line promise/avoid-new -- A cancellable timer must race the database read.
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("The public snapshot read timed out."));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
