import { describe, expect, test, vi } from "vitest";
import plugin from "../src/index";

describe("register() reload policy", () => {
  test("asks for a restart when the plugin config changes", () => {
    const registerReload = vi.fn();
    const api = {
      registrationMode: "full",
      registerReload,
      config: {},
      pluginConfig: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    };
    try { (plugin as { register: (a: unknown) => void }).register(api); } catch { /* later steps not under test */ }
    expect(registerReload).toHaveBeenCalledWith({ restartPrefixes: ["plugins.entries.multi-clawd.config"] });
  });
});
