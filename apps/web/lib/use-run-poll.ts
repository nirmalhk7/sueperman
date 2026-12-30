"use client";
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { api, type Audit, type DiwaliMessage, type Opportunity, type Run } from "@/lib/api";
import { useEventPoll } from "@/lib/use-event-poll";
import { startPolling } from "@/lib/polling";

const isComplete = (status: string) => ["completed", "partial", "failed"].includes(status);

type RunSetters = {
  setRun: Dispatch<SetStateAction<Run | null>>;
  signal: AbortSignal;
  setItems: Dispatch<SetStateAction<Opportunity[] | null>>;
  setMessages: Dispatch<SetStateAction<DiwaliMessage[]>>;
  setTimelineError: Dispatch<SetStateAction<string>>;
};
async function readMessages(id: string, isActive: () => boolean, setters: RunSetters) {
  try {
    const page = await api<{ items: DiwaliMessage[] }>(`/runs/${id}/agent-messages`, { signal: setters.signal });
    if (isActive()) { setters.setMessages(page.items); setters.setTimelineError(""); }
  } catch (error) { if (isActive()) setters.setTimelineError((error as Error).message); }
}
async function readRun(id: string, isActive: () => boolean, markLoaded: () => void, setters: RunSetters) {
  const data = await api<Run>(`/runs/${id}`, { signal: setters.signal });
  if (!isActive()) return false;
  markLoaded(); setters.setRun(data);
  if (data.collaboration_mode && data.collaboration_mode !== "deterministic") await readMessages(id, isActive, setters);
  if (!isActive()) return false;
  const completed = isComplete(data.status);
  if (completed) {
    const opportunities = await api<Opportunity[]>(`/opportunities?run_id=${id}`, { signal: setters.signal });
    if (isActive()) setters.setItems(opportunities);
  }
  return !completed;
}
export function useRunPoll(id: string) {
  const [run, setRun] = useState<Run | null>(null);
  const { events, eventError } = useEventPoll<Audit>(`/runs/${id}/events`, run && !isComplete(run.status));
  const [items, setItems] = useState<Opportunity[] | null>(null);
  const [error, setError] = useState("");
  const [messages, setMessages] = useState<DiwaliMessage[]>([]);
  const [timelineError, setTimelineError] = useState("");
  useEffect(() => startPolling({
    read: (isActive, markLoaded, signal) => readRun(id, isActive, markLoaded, { setRun, signal, setItems, setMessages, setTimelineError }),
    clearError: () => setError(""),
    reportError: (cause) => setError((cause as Error).message),
    timeout: () => setError("Run exceeded expected time. Refresh to inspect partial results."),
  }), [id]);
  return { run, events, items, error: error || eventError, messages, timelineError };
}
