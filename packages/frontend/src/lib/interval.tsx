import { useEffect, useRef } from 'react';

/**
 * Calls `callback` every `delay` ms. When the callback returns a promise, the next tick waits for it:
 * bridge calls run on the inspected page's main thread, and letting slow ones pile up behind each
 * other is what made the panel (and the page) crawl.
 */
export const useInterval = (callback: () => void | Promise<unknown>, delay: number | null) => {
  const savedCallback = useRef<() => void | Promise<unknown>>(() => {});

  // Remember the latest callback.
  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  // Set up the interval.
  useEffect(() => {
    if (delay === null) return;

    let busy = false;
    function tick() {
      if (busy) return;
      const result = savedCallback.current();
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        busy = true;
        (result as Promise<unknown>).then(
          () => (busy = false),
          () => (busy = false),
        );
      }
    }

    // Execute the callback immediately before setting the interval
    tick();
    const id = setInterval(tick, delay);
    return () => clearInterval(id);
  }, [delay]); // Execute this effect when `delay` changes
};
