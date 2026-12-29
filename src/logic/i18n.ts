import type { TFunction } from "i18next";

/**
 * Returns the shared i18next instance initialized by the Marketplace extension.
 * Keeping the runtime and locale bundles in the extension avoids duplicating them
 * in the custom app bundle.
 */
export function getI18n() {
  return window.Marketplace?.i18n;
}

export async function waitForI18n(timeoutMs = 5000) {
  const existing = getI18n();
  if (existing) return existing;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const instance = getI18n();
    if (instance) return instance;
  }

  return undefined;
}

export const t: TFunction = ((...args: Parameters<TFunction>) => {
  const instance = getI18n();
  if (!instance) return typeof args[0] === "string" ? args[0] : "";
  return instance.t(...args);
}) as TFunction;
