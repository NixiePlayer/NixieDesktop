import { createRootRoute, rootRouteId, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppShell } from "#/components/app-shell";
import { DiagnosticReport } from "#/components/diagnostic-report";
import { DataAccessView, PremiumRequiredView, SignInView } from "#/components/sign-in";
import { Button } from "#/components/ui/button";
import { Toaster } from "#/components/ui/toast";
import { TooltipProvider } from "#/components/ui/tooltip";
import { dropHeldPages } from "#/lib/api";
import { applyLanguage, useMessages } from "#/lib/i18n";
import { resetLibrary } from "#/lib/library";
import { applyTheme } from "#/lib/theme";
import { PlayerProvider } from "#/player";
import type { AuthState } from "#/shared/contracts";
import "../styles.css";

export const Route = createRootRoute({
	component: RootComponent,
	errorComponent: RootError,
});

function RootError({ error, reset }: { error: unknown; reset: () => void }) {
	const m = useMessages();
	return (
		<div className="flex flex-col items-start gap-3 py-12">
			<h1 className="text-2xl font-bold">{m.signin.somethingWentWrong}</h1>
			<p className="text-muted-foreground text-sm">{error instanceof Error ? error.message : String(error)}</p>
			<Button onClick={reset}>{m.common.tryAgain}</Button>
			<DiagnosticReport />
		</div>
	);
}

function RootComponent() {
	// Undefined until the first auth answer arrives, so the shell never flashes before the gate.
	const [auth, setAuth] = useState<AuthState>();
	// Set when the reader leaves the permission screen for the extension, which needs no permission.
	const [useLink, setUseLink] = useState(false);
	const router = useRouter();
	// The last account shown, kept through a sign-out.
	const account = useRef<string>(undefined);
	// Counts the changes of session, so an answer asked for before one is not applied after it.
	const changes = useRef(0);

	// Loaders already ran against the signed-out bridge and cached empty pages, so every auth
	// change has to drop that data or the shell renders an empty feed until staleTime expires.
	const changeAuth = useCallback(
		(next: AuthState) => {
			changes.current += 1;
			// Another account's library, ratings and feeds sit in stores all over the renderer, and requests
			// made for it are still to land in them. A new page is the one place none of that reaches.
			if (next.account && account.current && next.account !== account.current) {
				window.history.replaceState(null, "", "#/");
				return window.location.reload();
			}
			account.current = next.account ?? account.current;
			setAuth(next);
			// The same account signed in again may have changed meanwhile, and that store outlives the shell.
			resetLibrary();
			// So do the feeds and mixes held outside the router's cache, which invalidating does not reach.
			dropHeldPages();
			// `forcePending`, not a plain invalidate: the loaders already ran against the signed-out bridge
			// and cached the empty pages they answered with, and a revalidation renders that data while it
			// refetches. So the first thing a reader saw after signing in was "your home feed has nothing to
			// show yet", sitting there for the length of the first browse. Forcing the matches back to
			// pending draws each route's own skeleton instead. The root is left alone: it holds the gate
			// being rendered, and it has no loader to rerun anyway.
			void router.invalidate({ forcePending: true, filter: (match) => match.routeId !== rootRouteId });
		},
		[router]
	);

	useEffect(() => {
		const bridge = window.nixie;
		if (!bridge) return setAuth({ status: "signed-out" });
		void bridge.auth.state().then(
			// A push that arrived first is the newer answer.
			(state) => {
				account.current ??= state.account;
				setAuth((now) => now ?? state);
			},
			() => setAuth((now) => now ?? { status: "signed-out" })
		);
		void bridge.local.load().then((state) => {
			applyTheme(state.settings.theme);
			applyLanguage(state.settings.language);
		});
	}, []);

	// The extension holding the session reconnects after that first answer, and main pushes what it
	// made of the re-read. A change of status or of account is a change of session: a session confirmed
	// as the one already on screen must not send every page back to its skeleton, while a browser that
	// switched Google accounts while disconnected is another account's library wearing the same status.
	// Main tells the two apart by the account's token, since a name can be shared. A new avatar is neither.
	const status = auth?.status;
	useEffect(() => {
		return window.nixie?.auth.onAuthState((next) => {
			// The account menu's chooser stands over a session, and confirming that one leaves it open.
			const choosing = status === "choose-account" && next.status === "authenticated";
			if ((next.status !== status && !choosing) || next.account !== account.current) changeAuth(next);
			else if (!choosing) setAuth(next);
		});
	}, [status, changeAuth]);

	return (
		<PlayerProvider>
			{/* No grace period: a tip left and come back to waits its delay again. */}
			<TooltipProvider timeout={0}>
				{auth &&
					(auth.status === "authenticated" ? (
						<AppShell auth={auth} onAuthChange={changeAuth} />
					) : auth.status === "unentitled" ? (
						// A real session that holds no subscription. Not the sign-in view: nothing failed there,
						// and there is nothing on it to press that would change the answer.
						<PremiumRequiredView onSignedOut={changeAuth} />
					) : auth.status === "data-refused" && auth.browser && !useLink ? (
						// In place of a shell that would look signed in and play nothing. The sign-in view has its own
						// way to allow a browser, but here the account is linked already and only the folder is missing.
						<DataAccessView browser={auth.browser} onAllowed={changeAuth} onUseLink={() => setUseLink(true)} />
					) : (
						// `choose-account` reaches this level only from the account menu. A sign-in asks within its own view.
						<SignInView
							// A chooser whose session ended is a sign-in, with none of the accounts it offered.
							key={auth.status === "choose-account" ? "switch" : "sign-in"}
							switching={auth.status === "choose-account" ? auth.accounts : undefined}
							onSignedIn={changeAuth}
							onCancel={() => {
								const asked = changes.current;
								const settle = (next: AuthState) => asked === changes.current && changeAuth(next);
								void window.nixie?.auth.state().then(settle, () => settle({ status: "signed-out" }));
							}}
						/>
					))}
				<Toaster />
			</TooltipProvider>
		</PlayerProvider>
	);
}
