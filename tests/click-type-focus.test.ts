import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { OrcBrowserHost } from "../src/main/orc/browser-host.js";

test("visual typing checks the exact editable reached through a label at the scaled click point", async () => {
  class Input {
    type = "text";
    isConnected = true;
  }
  const intended = new Input();
  const other = new Input();
  const document = {
    activeElement: other,
    hasFocus: () => true,
    elementFromPoint: (x: number, y: number) => {
      assert.deepEqual([x, y], [20, 30]);
      return { closest: (selector: string) => selector === "label" ? { control: intended } : null };
    },
  };
  const context = vm.createContext({ document, HTMLInputElement: Input, HTMLTextAreaElement: class {} });
  const sent: string[] = [];
  const host = new OrcBrowserHost({
    getZoomFactor: () => 0.9,
    isFocused: () => true,
    focus: () => assert.fail("The typing guard must not redirect focus"),
    executeJavaScriptInIsolatedWorld: async (_world: number, scripts: { code: string }[]) =>
      vm.runInContext(scripts[0].code, context),
    sendInputEvent: (event: { keyCode: string }) => sent.push(event.keyCode),
  } as never, { x: 0, y: 0, width: 900, height: 540 });
  const token = await host.captureTypingTarget(36, 54, 1800, 1080);
  assert(token);
  assert.equal(await host.typeTextAtClickTarget("blocked", token), false);
  assert.deepEqual(sent, []);
  document.activeElement = intended;
  assert.equal(await host.typeTextAtClickTarget("ok", token), true);
  assert.deepEqual(sent, ["o", "k"]);
});
