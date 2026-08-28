import { useQuery, type UseQueryResult } from "@tanstack/react-query";

import { getJob, type JobInfo } from "./api";

export function useJob<T = Record<string, unknown>>(
  jobId: string | null,
): UseQueryResult<JobInfo<T>, Error> {
  return useQuery<JobInfo<T>, Error>({
    queryKey: ["job", jobId],
    enabled: Boolean(jobId),
    queryFn: () => getJob<T>(jobId!),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      // 400 ms keeps progress feedback snappy; jobs that have settled stop
      // polling entirely so we don't burn requests on idle pages.
      return status === "succeeded" || status === "failed" ? false : 400;
    },
    refetchOnWindowFocus: false,
  });
}
