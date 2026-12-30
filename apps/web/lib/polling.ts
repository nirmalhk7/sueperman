import { isRetryableReadError } from "@/lib/api";

type PollOptions = {
  read: (isActive: () => boolean, markLoaded: () => void, signal: AbortSignal) => Promise<boolean>;
  clearError: () => void;
  reportError: (error: unknown) => void;
  timeout: () => void;
};

function canRetry(error: unknown, loaded: boolean, failures: number) {
  return isRetryableReadError(error) && (loaded || failures < 3);
}

export function startPolling(options: PollOptions) {
  const controller = new AbortController();
  const isActive = () => !controller.signal.aborted;
  let loaded = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => {
    stop();
    options.timeout();
  }, 95000);

  function stop() {
    clearTimeout(deadline);
    clearTimeout(timer);
    controller.abort();
  }

  async function poll() {
    try {
      const ongoing = await options.read(isActive, () => { loaded = true; }, controller.signal);
      if (!isActive()) return;
      options.clearError();
      if (!ongoing) return stop();
    } catch (error) {
      if (!isActive()) return;
      options.reportError(error);
      failures++;
      if (!canRetry(error, loaded, failures)) return stop();
    }
    timer = setTimeout(() => void poll(), 800);
  }

  void poll();
  return stop;
}
