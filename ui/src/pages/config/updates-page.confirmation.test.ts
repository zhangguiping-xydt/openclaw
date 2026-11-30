/* @vitest-environment jsdom */

import { createComponent } from "solid-js";
import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import { client, type RequestFn } from "../../app/overlays-access.test-support.ts";
import { createApplicationOverlays } from "../../app/overlays.ts";
import { updateRunHarness } from "../../app/update-run.test-support.ts";
import { createModalDialogTestFixture } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import { UpdatesPage } from "./updates-page.tsx";
import { createUpdatesViewProps } from "./updates.test-support.ts";

it("uses the connected Gateway version to keep a previous failure read-only", async () => {
  const run = createUpdateRunFixture({
    phase: "finished",
    status: "failed",
    reason: "global-install-failed",
    verification: { serviceRunning: true, runningVersion: "1.0.0" },
    finishedAtMs: Date.now(),
  });
  const harness = updateRunHarness(async (method) =>
    method === "update.status" ? { lastRun: run } : {},
  );
  harness.update({
    hello: {
      ...harness.gateway.snapshot.hello!,
      server: { version: "2.0.0" },
      features: { methods: ["update.run", "update.status"] },
    },
  });
  const overlays = createApplicationOverlays(harness.gateway);
  const context = {
    gateway: harness.gateway,
    overlays,
    config: { current: { serverVersion: "1.0.0" }, subscribe: () => () => undefined },
    nativeDeviceSettings: null,
  } as unknown as ApplicationContext;
  const mounted = mountSolid(() =>
    createComponent(UpdatesPage, {
      ...createUpdatesViewProps({ configObject: {} }),
      context,
      onCheckStatus: () => overlays.refreshUpdateStatus(),
    }),
  );
  try {
    await overlays.refreshUpdateStatus();
    flush();
    expect(mounted.container.textContent).toContain("Last update run failed");
    expect(mounted.queryByRole("button", { name: "Retry update" })).toBeNull();
  } finally {
    mounted.unmount();
    overlays.dispose();
  }
});

it.each(["loading", "open"] as const)(
  "retires a Gateway update confirmation when its target changes while %s",
  async (stage) => {
    const dialog = createModalDialogTestFixture();
    const run = createUpdateRunFixture();
    const replies: Record<string, unknown> = {
      "update.run": { runId: run.runId },
      "update.runs.get": { run },
      "update.status": {
        updateAvailable: { channel: "stable", currentVersion: "1.0.0", latestVersion: "2.0.0" },
      },
    };
    const request = () =>
      dialog.mockRequest<Parameters<RequestFn>, unknown>(async (method) =>
        Object.hasOwn(replies, method) ? replies[method] : {},
      );
    const requestA = request();
    const requestB = request();
    const harness = updateRunHarness(requestA);
    harness.update({
      hello: {
        ...harness.gateway.snapshot.hello!,
        features: { methods: ["update.run", "update.status"] },
      },
    });
    const overlays = createApplicationOverlays(harness.gateway);
    const context = {
      gateway: harness.gateway,
      overlays,
      config: { current: { serverVersion: "1.0.0" }, subscribe: () => () => undefined },
      nativeDeviceSettings: null,
    } as unknown as ApplicationContext;
    const mounted = mountSolid(() =>
      createComponent(UpdatesPage, {
        ...createUpdatesViewProps({ configObject: {} }),
        context,
        nowMs: undefined,
        onCheckStatus: () => overlays.refreshUpdateStatus(),
      }),
    );
    const updateButton = () =>
      mounted.getByRole<HTMLButtonElement>("button", { name: "Update Gateway…" });
    const confirmButton = () =>
      document.body.querySelector<HTMLButtonElement>(
        "openclaw-modal-dialog openclaw-modal-actions .btn.danger",
      );
    const updateCalls = (calls: typeof requestA.mock.calls) =>
      calls.filter(([method]) => method === "update.run");
    try {
      await overlays.refreshUpdateStatus();
      flush();
      updateButton().click();
      if (stage === "open") {
        await dialog.waitFor(() => expect(confirmButton()).not.toBeNull());
        expect(updateButton().disabled).toBe(true);
      }
      // No await in the loading case: retire A before the lazy import can resume.
      harness.gateway.connection.gatewayUrl = "ws://other-gateway.test";
      harness.update({ client: client(requestB) });
      await vi.dynamicImportSettled();
      confirmButton()?.click();
      await vi.dynamicImportSettled();
      expect([requestA, requestB].map((rpc) => updateCalls(rpc.mock.calls))).toEqual([[], []]);
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();

      await overlays.refreshUpdateStatus();
      flush();
      updateButton().click();
      await dialog.waitFor(() => expect(confirmButton()).not.toBeNull());
      confirmButton()!.click();
      await dialog.waitFor(() => expect(updateCalls(requestB.mock.calls)).toHaveLength(1));
      expect(updateCalls(requestA.mock.calls)).toEqual([]);
    } finally {
      mounted.unmount();
      await dialog.cleanup();
      overlays.dispose();
    }
  },
);

it("shows container image redeploy guidance for container-image host-managed installs while keeping generic copy for other owners", async () => {
  const statusResponse = {
    sentinel: null,
    updateAvailable: null,
    effectiveChannel: "stable" as const,
    installOwner: "container-image" as const,
  };
  const harness = updateRunHarness(async (method) =>
    method === "update.status" ? statusResponse : {},
  );
  harness.update({
    hello: {
      ...harness.gateway.snapshot.hello!,
      server: { version: "2026.11.3" },
      // Official host-owned container images omit update.run from advertised methods.
      features: { methods: ["update.status"] },
    },
  });
  const overlays = createApplicationOverlays(harness.gateway);
  const context = {
    gateway: harness.gateway,
    overlays,
    config: { current: { serverVersion: "2026.11.3" }, subscribe: () => () => undefined },
    nativeDeviceSettings: null,
  } as unknown as ApplicationContext;
  const mounted = mountSolid(() =>
    createComponent(UpdatesPage, {
      ...createUpdatesViewProps({ configObject: {}, canUpdate: false }),
      context,
      onCheckStatus: () => overlays.refreshUpdateStatus(),
    }),
  );
  try {
    await overlays.refreshUpdateStatus();
    flush();
    expect(mounted.queryByRole("button", { name: "Update Gateway…" })).toBeNull();
    expect(mounted.container.textContent).toContain(
      "Updates are managed by the container image. Pull or build the target image, then redeploy it with the same state/config mounts.",
    );
  } finally {
    mounted.unmount();
    overlays.dispose();
  }

  const macHarness = updateRunHarness(async (method) =>
    method === "update.status"
      ? { sentinel: null, updateAvailable: null, effectiveChannel: "stable", installOwner: "macos-app" }
      : {},
  );
  macHarness.update({
    hello: {
      ...macHarness.gateway.snapshot.hello!,
      server: { version: "2026.11.3" },
      features: { methods: ["update.status"] },
    },
  });
  const macOverlays = createApplicationOverlays(macHarness.gateway);
  const macContext = {
    gateway: macHarness.gateway,
    overlays: macOverlays,
    config: { current: { serverVersion: "2026.11.3" }, subscribe: () => () => undefined },
    nativeDeviceSettings: null,
  } as unknown as ApplicationContext;
  const macMounted = mountSolid(() =>
    createComponent(UpdatesPage, {
      ...createUpdatesViewProps({ configObject: {}, canUpdate: false }),
      context: macContext,
      onCheckStatus: () => macOverlays.refreshUpdateStatus(),
    }),
  );
  try {
    await macOverlays.refreshUpdateStatus();
    flush();
    expect(macMounted.queryByRole("button", { name: "Update Gateway…" })).toBeNull();
    expect(macMounted.container.textContent).toContain(
      "Updates are managed by the app or host that runs this Gateway.",
    );
    expect(macMounted.container.textContent).not.toContain("container image");
  } finally {
    macMounted.unmount();
    macOverlays.dispose();
  }
});
