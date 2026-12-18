import assert from "node:assert/strict";
import { test } from "node:test";
import { privateRuntimeEnvironment } from "./runtime-environment.js";

test("private runtime preserves implicit session-bus discovery", () => {
  assert.deepEqual(privateRuntimeEnvironment("/private/runtime", {}, { XDG_RUNTIME_DIR: "/run/user/1000" }), {
    XDG_RUNTIME_DIR: "/private/runtime", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  });
  assert.deepEqual(privateRuntimeEnvironment("/private/runtime", { XDG_RUNTIME_DIR: "/custom/runtime" }, {
    XDG_RUNTIME_DIR: "/run/user/1000",
  }), { XDG_RUNTIME_DIR: "/private/runtime", DBUS_SESSION_BUS_ADDRESS: "unix:path=/custom/runtime/bus" });
});

test("explicit or inherited bus addresses, including empty addresses, are not replaced", () => {
  for (const bus of ["unix:path=/configured/bus", ""]) {
    assert.deepEqual(privateRuntimeEnvironment("/private/runtime", { DBUS_SESSION_BUS_ADDRESS: bus }, {
      XDG_RUNTIME_DIR: "/run/user/1000",
    }), { XDG_RUNTIME_DIR: "/private/runtime" });
    assert.deepEqual(privateRuntimeEnvironment("/private/runtime", {}, {
      XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: bus,
    }), { XDG_RUNTIME_DIR: "/private/runtime" });
  }
});

test("bus fallback requires an absolute inherited runtime and escapes address delimiters", () => {
  for (const runtime of [undefined, "", "relative"]) {
    assert.deepEqual(privateRuntimeEnvironment("/private/runtime", {}, { XDG_RUNTIME_DIR: runtime }), {
      XDG_RUNTIME_DIR: "/private/runtime",
    });
  }
  assert.equal(privateRuntimeEnvironment("/private/runtime", { XDG_RUNTIME_DIR: "/run/a,b;é" }, {})
    .DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/a%2cb%3b%c3%a9/bus");
});
