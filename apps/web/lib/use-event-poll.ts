"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { startPolling } from "@/lib/polling";

// A terminal status must trigger a fresh read after the final events commit.
export function useEventPoll<T>(path: string, ongoing: boolean | null) {
  const [events, setEvents] = useState<T[]>([]);
  const [eventError, setEventError] = useState("");
  useEffect(() => {
    if (ongoing === null) return;
    return startPolling({
      async read(isActive, markLoaded, signal) {
        const data = await api<T[]>(path, { signal });
        if (isActive()) { markLoaded(); setEvents(data); }
        return ongoing;
      },
      clearError: () => setEventError(""),
      reportError: error => setEventError((error as Error).message),
      timeout: () => setEventError("Activity timed out. Refresh to see the latest events."),
    });
  }, [path, ongoing]);
  return { events, eventError };
}
