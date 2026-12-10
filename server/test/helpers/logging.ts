import { resetSync } from "@logtape/logtape";
import { appLogBuffer, configureLogging } from "../../src/logging/logging.ts";

/** Captures formatted `crhs` app log lines into `appLogBuffer` without writing to stdout. */
export function captureAppLogs(): { lines: () => string[]; clear: () => void; restore: () => void } {
	appLogBuffer.clear();
	configureLogging({ stdout: false });
	return {
		lines: () => appLogBuffer.lines(),
		clear: () => appLogBuffer.clear(),
		restore: () => {
			appLogBuffer.clear();
			resetSync();
		},
	};
}
