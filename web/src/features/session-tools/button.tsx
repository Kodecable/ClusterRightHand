import { useLingui } from "@lingui/react/macro";
import { PanelRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSessionTools } from "./context";

/**
 * Opens the session tools dock, or collapses it again (doc/design/webui.md "Session tools"). It sits in the
 * session header, and only where the dock fits: a narrow screen keeps the existing navigation instead.
 * Rendered outside a concrete session page (including the draft) there is no dock, so it renders nothing.
 */
export function SessionToolsButton() {
	const { t } = useLingui();
	const tools = useSessionTools();
	if (tools === undefined) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="icon-sm"
			className="hidden shrink-0 lg:inline-flex"
			aria-label={t`Session tools`}
			title={t`Session tools`}
			aria-expanded={tools.open}
			aria-controls="session-tools-dock"
			data-testid="session-tools-toggle"
			onClick={tools.toggle}
		>
			<PanelRightIcon />
		</Button>
	);
}
