import {
  buildPreparedWslBwrapArgs,
  buildWslBwrapCommandArgs,
  WSL_BWRAP_LAUNCHER_PATH,
  type WslBwrapPreparation,
} from "../wsl-bwrap-launcher.js";

/** Compose the same two stages used by execution-isolation and spawn for native fixtures. */
export function preparedWslLaunchArgs(request: {
  distro: string; launcher?: string; bwrap: string; preparation: WslBwrapPreparation;
  network: "inherit" | "deny"; pidfile: string; command: string; args: string[];
}): string[] {
  return buildWslBwrapCommandArgs({
    ...request,
    cwd: request.preparation.cwd.path,
    launcher: request.launcher ?? WSL_BWRAP_LAUNCHER_PATH,
    launchArgs: buildPreparedWslBwrapArgs(request.preparation, request.bwrap, request.network),
  });
}
