"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import type { JobInfo } from "./api";

/**
 * Wraps a job-creation API call so the "click → result visible" path has
 * zero dead-time. Two problems this fixes:
 *
 *   1. The API round-trip to create the job takes 200–500 ms over a
 *      Cloudflare tunnel. During that window, useJob has no data and
 *      the JobProgress component renders null. User sees nothing change
 *      after clicking Run and assumes the click was lost.
 *
 *   2. After the create returns and we call `setAutoJobId(j.id)`, useJob
 *      still has to fire its first poll (~200 ms + 600 ms refetch
 *      interval worst case). Same dead window.
 *
 * The hook handles both:
 *
 *   - `submitting` flips true *synchronously* on click, so the caller
 *     can show "Submitting…" in the button immediately.
 *   - On success we `setQueryData(["job", id], initialJob)`, which
 *     primes useJob's cache so its very next render returns the job
 *     instead of null. No first-poll wait.
 *
 * Callers stay simple: replace `await createJob(...)` with
 * `await submit(createJob(...))` and pass the returned `submitting` /
 * `error` into the panel UI.
 */
export interface SubmitResult<T> {
  job: JobInfo<T> | null;
  error: Error | null;
}

export interface UseJobSubmitResult {
  /**
   * Wrap a `createJob` promise. Returns `{job, error}`; exactly one is
   * non-null. Returning both inline (rather than via React state) lets
   * the caller toast the error message synchronously in the same tick
   * — React state would only be visible on the next render, which is
   * too late for the toast call site.
   */
  submit: <T>(fn: Promise<JobInfo<T>>) => Promise<SubmitResult<T>>;
  /** True between click and API response. */
  submitting: boolean;
}

export function useJobSubmit(): UseJobSubmitResult {
  const qc = useQueryClient();
  const [submitting, setSubmitting] = useState(false);

  // CRITICAL: memoize submit. If callers put it in a useEffect dep array
  // (PromptPanel does), an unstable identity causes the effect to re-fire
  // on every render — and each fire submits a new job. With setSubmitting
  // and the cache update both triggering re-renders, you get 3–5
  // duplicated jobs per actual user action. Don't add any deps that
  // change per render here.
  const submit = useCallback(
    async <T,>(fn: Promise<JobInfo<T>>): Promise<SubmitResult<T>> => {
      setSubmitting(true);
      try {
        const job = await fn;
        // Seed useJob's cache so the next render of any consumer sees the
        // initial "pending" Job rather than null. TanStack will overwrite
        // this on its first real poll.
        qc.setQueryData(["job", job.id], job);
        return { job, error: null };
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        return { job: null, error: err };
      } finally {
        setSubmitting(false);
      }
    },
    [qc],
  );

  return { submit, submitting };
}
