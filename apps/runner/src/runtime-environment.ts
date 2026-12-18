import { posix } from "node:path";

/** Preserve implicit session-bus discovery when moving writes into a private runtime leaf.
 * This names an already visible socket; it grants no filesystem writes or new mounts. */
export function privateRuntimeEnvironment(
  directory: string,
  env: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const runtime = env.XDG_RUNTIME_DIR ?? inherited.XDG_RUNTIME_DIR;
  const bus = env.DBUS_SESSION_BUS_ADDRESS ?? inherited.DBUS_SESSION_BUS_ADDRESS;
  // D-Bus addresses use percent-escaped UTF-8 bytes.
  const escape = (path: string): string => [...Buffer.from(path)].map((byte) =>
    /[A-Za-z0-9_/.-]/u.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) :
      `%${byte.toString(16).padStart(2, "0")}`).join("");
  return {
    ...(bus === undefined && runtime && posix.isAbsolute(runtime)
      ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${escape(posix.join(runtime, "bus"))}` } : {}),
    XDG_RUNTIME_DIR: directory,
  };
}
