import type { Job } from "@/lib/types";

/** Older unfinished jobs are abandoned; they must not keep the dashboard polling. */
export const IN_FLIGHT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function hasInFlightJobs(
  list: Pick<Job, "status" | "createdAt" | "updatedAt">[],
  now = Date.now(),
) {
  return list.some(
    (job) =>
      (job.status === "queued" ||
        job.status === "dispatched" ||
        job.status === "delivering") &&
      now - Date.parse(job.updatedAt || job.createdAt) < IN_FLIGHT_MAX_AGE_MS,
  );
}
