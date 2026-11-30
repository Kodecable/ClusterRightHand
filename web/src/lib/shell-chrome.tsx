import { createContext, useContext } from "react";

/**
 * What a page may ask of the shell's own chrome (doc/design/webui.md "Shell, theme and language"). Today it
 * is one thing: folding the navigation to its icon rail while a page needs the width, without overwriting the
 * user's own open/collapsed choice. The shell restores that choice when the page folds it back.
 */
export interface ShellChrome {
	foldNavigation(folded: boolean): void;
}

const ShellChromeContext = createContext<ShellChrome>({ foldNavigation: () => {} });

export function ShellChromeProvider({ value, children }: { value: ShellChrome; children: React.ReactNode }) {
	return <ShellChromeContext.Provider value={value}>{children}</ShellChromeContext.Provider>;
}

/**
 * Outside the shell (a page rendered alone in a test) folding has nothing to act on, so the default does
 * nothing rather than failing the render.
 */
export function useShellChrome(): ShellChrome {
	return useContext(ShellChromeContext);
}
