import React from "react";
import { render, type Instance } from "ink";
import { App, type AppProps } from "./App";

const RESIZE_DEBOUNCE_MS = 120;

export function restoreTerminalState(): void {
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {}
    try {
      process.stdin.pause();
    } catch {}
  }
  if (process.stdout.isTTY) {
    try {
      // Disable bracketed paste and ensure cursor is visible on exit/crash
      process.stdout.write("\x1B[?2004l\x1B[?25h");
    } catch {}
  }
}

export async function startInkTui(props: Omit<AppProps, "subscribeResize">): Promise<void> {
  const inkResizeListeners = new Set<(...args: any[]) => void>();
  const appResizeListeners = new Set<() => void>();
  let resizeTimer: NodeJS.Timeout | undefined;
  let instance: Instance | undefined;

  const handleRawResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      try {
        instance?.clear();
      } catch {}
      if (process.stdout.isTTY) {
        process.stdout.write("\x1B[2J\x1B[3J\x1B[H");
      }
      for (const listener of inkResizeListeners) {
        try {
          listener();
        } catch {}
      }
      for (const listener of appResizeListeners) {
        listener();
      }
    }, RESIZE_DEBOUNCE_MS);
  };

  if (process.stdout.isTTY) {
    process.stdout.on("resize", handleRawResize);
  }

  // Proxy process.stdout so Ink's internal `resize` listener is debounced and
  // preceded by a full screen clear, preventing terminal reflow ghosting.
  const debouncedStdout = new Proxy(process.stdout, {
    get(target, prop, receiver) {
      if (prop === "on" || prop === "addListener") {
        return (event: string | symbol, listener: (...args: any[]) => void) => {
          if (event === "resize") {
            inkResizeListeners.add(listener);
            return receiver;
          }
          (target[prop] as any).call(target, event, listener);
          return receiver;
        };
      }
      if (prop === "off" || prop === "removeListener") {
        return (event: string | symbol, listener: (...args: any[]) => void) => {
          if (event === "resize") {
            inkResizeListeners.delete(listener);
            return receiver;
          }
          (target[prop] as any).call(target, event, listener);
          return receiver;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const subscribeResize = (listener: () => void) => {
    appResizeListeners.add(listener);
    return () => {
      appResizeListeners.delete(listener);
    };
  };

  try {
    instance = render(<App {...props} subscribeResize={subscribeResize} />, {
      stdout: debouncedStdout,
      exitOnCtrlC: false,
    });
    await instance.waitUntilExit();
  } finally {
    if (resizeTimer) clearTimeout(resizeTimer);
    if (process.stdout.isTTY) {
      process.stdout.off("resize", handleRawResize);
    }
    restoreTerminalState();
  }
}
