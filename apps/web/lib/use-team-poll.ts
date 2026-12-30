"use client";
import { useEffect, useState } from "react";
import { api, type Collaboration, type TeamEvent } from "@/lib/api";
import { useEventPoll } from "@/lib/use-event-poll";
import { startPolling } from "@/lib/polling";

const active = ["queued", "investigating", "challenging", "building"];
export function useTeamPoll(id: string) {
  const [run, setRun] = useState<Collaboration | null>(null);
  const { events, eventError } = useEventPoll<TeamEvent>(
    `/collaborations/${id}/events`, run && active.includes(run.status),
  );
  const [pollError, setPollError] = useState("");
  useEffect(() => startPolling({
    async read(isActive, markLoaded, signal) {
      const data = await api<Collaboration>(`/collaborations/${id}`, { signal });
      if (isActive()) { markLoaded(); setRun(data); }
      return active.includes(data.status);
    },
    clearError: () => setPollError(""),
    reportError: (error) => setPollError((error as Error).message),
    timeout: () => setPollError("Run exceeded expected time. Refresh for partial results."),
  }), [id]);
  return { run, setRun, events, pollError: pollError || eventError };
}
