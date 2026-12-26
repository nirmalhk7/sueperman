"use client";
import { useEffect, useState } from "react";
import { api, type Collaboration, type TeamEvent } from "@/lib/api";
import { startPolling } from "@/lib/polling";

const active = ["queued", "investigating", "challenging", "building"];
export function useTeamPoll(id: string) {
  const [run, setRun] = useState<Collaboration | null>(null);
  const [events, setEvents] = useState<TeamEvent[]>([]);
  const [pollError, setPollError] = useState("");
  useEffect(() => startPolling({
    async read(isActive, markLoaded) {
      const [data, timeline] = await Promise.all([
        api<Collaboration>(`/collaborations/${id}`), api<TeamEvent[]>(`/collaborations/${id}/events`),
      ]);
      if (isActive()) { markLoaded(); setRun(data); setEvents(timeline); }
      return active.includes(data.status);
    },
    clearError: () => setPollError(""),
    reportError: (error) => setPollError((error as Error).message),
    timeout: () => setPollError("Run exceeded expected time. Refresh for partial results."),
  }), [id]);
  return { run, setRun, events, pollError };
}
