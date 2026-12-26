import { isRetryableReadError } from "@/lib/api";

type PollOptions = {
  read: (isActive: () => boolean, markLoaded: () => void) => Promise<boolean>;
  clearError: () => void;
  reportError: (error: unknown) => void;
  timeout: () => void;
};
type PollState = { active: boolean; loaded: boolean; failures: number; started: number; timer?: ReturnType<typeof setTimeout> };
const withinDeadline = (state: PollState) => Date.now() - state.started < 95000;
const schedule = (options: PollOptions, state: PollState) => { state.timer = setTimeout(() => void poll(options, state), 800); };

function onSuccess(options: PollOptions, state: PollState, ongoing: boolean) {
  if (!state.active) return;
  options.clearError();
  if (ongoing) {
    if (withinDeadline(state)) schedule(options, state);
    else options.timeout();
  }
}
function onFailure(options: PollOptions, state: PollState, error: unknown) {
  if (!state.active) return;
  options.reportError(error);
  if (!state.loaded) state.failures += 1;
  if ((state.loaded || state.failures < 3) && isRetryableReadError(error) && withinDeadline(state)) schedule(options, state);
}
async function poll(options: PollOptions, state: PollState) {
  try {
    const ongoing = await options.read(() => state.active, () => { state.loaded = true; });
    onSuccess(options, state, ongoing);
  } catch (error) { onFailure(options, state, error); }
}
export function startPolling(options: PollOptions) {
  const state: PollState = { active: true, loaded: false, failures: 0, started: Date.now() };
  void poll(options, state);
  return () => { state.active = false; clearTimeout(state.timer); };
}
