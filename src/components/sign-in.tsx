import { ChevronRight, Globe, LockOpen, Puzzle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import markDev from "#/assets/logo-dev.png";
import markProd from "#/assets/logo.png";
import { useMessages } from "#/lib/i18n";
import { platform } from "#/lib/platform";
import type {
	AuthState,
	BlockedBrowser,
	BrowserList,
	BrowserAccount,
	ExtensionSource,
	GoogleAccount,
} from "#/shared/contracts";
import { DiagnosticReport } from "./diagnostic-report";
import { OverlayScroll } from "./overlay-scroll";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Skeleton } from "./ui/skeleton";

// One SVG filter, inlined so the panel needs no asset and no network. It is what keeps the
// gradient from banding on a large dark window.
const GRAIN =
	"url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")";

/**
 * The app icon itself, which is a full-colour mark with a background of its own rather than a glyph
 * taking `currentColor`, so it is drawn as the badge instead of sitting inside one. Development gets
 * the blue mark the dock is showing it under, for the same reason the dock does.
 */
const MARK = import.meta.env.DEV ? markDev : markProd;

/** Decoration only. There is no session yet, so there is no artwork to draw this from. */
function HeroPanel() {
	const m = useMessages();
	return (
		<div className="relative hidden flex-1 flex-col justify-between overflow-hidden p-10 lg:flex">
			<div
				aria-hidden
				className="pointer-events-none absolute inset-0 bg-[radial-gradient(80%_60%_at_20%_15%,color-mix(in_oklab,var(--primary)_45%,transparent),transparent_70%),radial-gradient(60%_50%_at_75%_85%,color-mix(in_oklab,var(--primary)_25%,transparent),transparent_70%)]"
			/>
			<div
				aria-hidden
				className="pointer-events-none absolute inset-0 opacity-15 mix-blend-overlay"
				style={{ backgroundImage: GRAIN }}
			/>
			<img src={MARK} alt="" className="relative size-11 rounded-xl" />
			<div className="relative flex flex-col gap-4">
				<p className="max-w-md text-5xl font-bold tracking-tight text-balance">{m.signin.heroTitle}</p>
				<p className="text-muted-foreground max-w-sm">{m.signin.heroBody}</p>
			</div>
		</div>
	);
}

function AccountRow({
	account,
	disabled,
	onSelect,
}: {
	account: BrowserAccount;
	disabled: boolean;
	onSelect: () => void;
}) {
	const m = useMessages();
	const name = account.accountName ?? account.browser;
	// The browser is only in the icon once a profile names itself, so the detail line states it too.
	const detail = [account.accountEmail ?? account.label, name === account.browser ? undefined : account.browser]
		.filter(Boolean)
		.join(" · ");
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onSelect}
			aria-label={m.signin.continueWith(name, detail)}
			className="border-border bg-card hover:bg-accent flex items-center gap-3 rounded-xl border p-3 text-left transition-colors disabled:pointer-events-none disabled:opacity-60"
		>
			<span className="relative shrink-0">
				{account.icon ? (
					<img src={account.icon} alt="" className="size-8" />
				) : (
					<span className="bg-muted flex size-8 items-center justify-center rounded-md">
						<Globe className="text-muted-foreground size-4" />
					</span>
				)}
				{account.avatar && (
					<img
						src={account.avatar}
						alt=""
						className="ring-card absolute -right-1 -bottom-1 size-5 rounded-full ring-2"
					/>
				)}
			</span>
			<span className="flex min-w-0 flex-col">
				<span className="truncate text-sm font-medium">{name}</span>
				{detail && <span className="text-muted-foreground truncate text-xs">{detail}</span>}
			</span>
			<ChevronRight className="text-muted-foreground ml-auto size-4 shrink-0" />
		</button>
	);
}

/** A browser macOS keeps from Nixie, which has no account to name until the reader allows its folder. */
function BlockedBrowserRow({
	blocked,
	disabled,
	onAllow,
}: {
	blocked: BlockedBrowser;
	disabled: boolean;
	onAllow: () => void;
}) {
	const m = useMessages();
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onAllow}
			className="border-border bg-card hover:bg-accent flex items-center gap-3 rounded-xl border p-3 text-left transition-colors disabled:pointer-events-none disabled:opacity-60"
		>
			{blocked.icon ? (
				<img src={blocked.icon} alt="" className="size-8 shrink-0" />
			) : (
				<span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-md">
					<Globe className="text-muted-foreground size-4" />
				</span>
			)}
			<span className="flex min-w-0 flex-col">
				<span className="truncate text-sm font-medium">{m.signin.allowBrowser(blocked.browser)}</span>
				<span className="text-muted-foreground truncate text-xs">{m.signin.allowBrowserDetail}</span>
			</span>
			<LockOpen className="text-muted-foreground ml-auto size-4 shrink-0" />
		</button>
	);
}

/**
 * Shown once a folder was picked and macOS still refuses the browser: the same permission, switched on
 * by hand. It restarts rather than checking again, since a permission from System Settings may reach
 * only a process started after it.
 */
function StillBlocked({ browser }: { browser: string }) {
	const m = useMessages();
	const [busy, setBusy] = useState(false);
	return (
		<div className="border-border flex flex-col items-start gap-3 rounded-xl border border-dashed p-4">
			<p className="text-muted-foreground text-sm">{m.signin.dataAccess.stillBlocked(browser)}</p>
			<ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
				<li>{m.signin.dataAccess.stepOpen}</li>
				<li>{m.signin.dataAccess.stepTurnOn(browser)}</li>
				<li>{m.signin.dataAccess.stepRestart}</li>
			</ol>
			<div className="flex flex-wrap gap-2">
				<Button variant="outline" size="sm" onClick={() => void window.nixie?.app.openPrivacySettings()}>
					{m.signin.dataAccess.openSettings}
				</Button>
				<Button
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => {
						setBusy(true);
						void window.nixie?.app.relaunch().finally(() => setBusy(false));
					}}
				>
					{m.signin.dataAccess.restart}
				</Button>
			</div>
		</div>
	);
}

/** One of the accounts or channels a session can be used as, offered when it holds more than one. */
function GoogleAccountRow({
	account,
	disabled,
	onSelect,
}: {
	account: GoogleAccount;
	disabled: boolean;
	onSelect: () => void;
}) {
	const m = useMessages();
	const detail = [account.handle, account.owner].filter(Boolean).join(" · ");
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onSelect}
			aria-label={m.signin.continueWith(account.name, detail)}
			className="border-border bg-card hover:bg-accent flex items-center gap-3 rounded-xl border p-3 text-left transition-colors disabled:pointer-events-none disabled:opacity-60"
		>
			{account.avatarUrl ? (
				<img src={account.avatarUrl} alt="" className="size-8 shrink-0 rounded-full object-cover" />
			) : (
				<span className="bg-muted size-8 shrink-0 rounded-full" />
			)}
			<span className="flex min-w-0 flex-col">
				<span className="truncate text-sm font-medium">{account.name}</span>
				{detail && <span className="text-muted-foreground truncate text-xs">{detail}</span>}
			</span>
			<ChevronRight className="text-muted-foreground ml-auto size-4 shrink-0" />
		</button>
	);
}

/**
 * The extension path, primary on Windows where the disk read reaches only Firefox, secondary
 * elsewhere. A connected profile that holds no session is shown and refused rather than hidden, since
 * "nothing happened" reads worse than a row that says why. The account name is not shown because the
 * extension cannot know it: it is filled in from the linked session after, the same rule the disk
 * path follows.
 */
function ExtensionBlock({
	sources,
	disabled,
	onLink,
}: {
	sources: ExtensionSource[];
	disabled: boolean;
	onLink: (installId: string, pairingSecret: string) => void;
}) {
	const m = useMessages();
	return (
		<div className="flex flex-col gap-3">
			<h2 className="text-sm font-medium">{m.signin.extensionTitle}</h2>
			{sources.length > 0 ? (
				<div className="flex flex-col gap-2">
					{sources.map((source) =>
						source.signedIn ? (
							<ExtensionPairingRow key={source.installId} source={source} disabled={disabled} onLink={onLink} />
						) : (
							<div
								key={source.installId}
								className="border-border flex items-center gap-3 rounded-xl border p-3 opacity-60"
							>
								<span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-md">
									<Puzzle className="text-muted-foreground size-4" />
								</span>
								<span className="flex min-w-0 flex-col">
									<span className="truncate text-sm font-medium">{source.browser}</span>
									<span className="text-muted-foreground truncate text-xs">
										{m.signin.notSignedInTo}{" "}
										<a
											href="https://music.youtube.com"
											target="_blank"
											rel="noreferrer"
											className="text-foreground underline underline-offset-4"
										>
											music.youtube.com
										</a>
									</span>
								</span>
							</div>
						)
					)}
				</div>
			) : (
				<div className="border-border flex flex-col gap-2 rounded-xl border border-dashed p-4">
					<p className="text-muted-foreground text-sm">
						{platform === "win32" ? m.signin.extensionWindows : m.signin.extensionFallback}
						{m.signin.installBefore}
						<a
							href="https://github.com/NixiePlayer/nixie-link-extension#install"
							target="_blank"
							rel="noreferrer"
							className="text-foreground underline underline-offset-4"
						>
							{m.signin.installGuide}
						</a>
						{m.signin.installAfter}
					</p>
				</div>
			)}
		</div>
	);
}

function ExtensionPairingRow({
	source,
	disabled,
	onLink,
}: {
	source: ExtensionSource;
	disabled: boolean;
	onLink: (installId: string, pairingSecret: string) => void;
}) {
	const m = useMessages();
	const [pairingSecret, setPairingSecret] = useState("");
	const id = `pairing-${source.installId}`;
	return (
		<form
			className="border-border bg-card flex flex-col gap-3 rounded-xl border p-3"
			onSubmit={(event) => {
				event.preventDefault();
				onLink(source.installId, pairingSecret.trim());
			}}
		>
			<div className="flex items-center gap-3">
				<span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-md">
					<Puzzle className="text-muted-foreground size-4" />
				</span>
				<span className="flex min-w-0 flex-col">
					<span className="truncate text-sm font-medium">{source.browser}</span>
					<span className="text-muted-foreground truncate text-xs">{m.signin.connectedThroughExtension}</span>
				</span>
			</div>
			<FieldGroup className="gap-3">
				<Field data-disabled={disabled}>
					<FieldLabel htmlFor={id}>{m.signin.pairingCode}</FieldLabel>
					<Input
						id={id}
						type="password"
						value={pairingSecret}
						onChange={(event) => setPairingSecret(event.target.value)}
						pattern="[A-Za-z0-9_-]{43}"
						minLength={43}
						maxLength={43}
						autoComplete="off"
						spellCheck={false}
						disabled={disabled}
						required
					/>
					<FieldDescription>{m.signin.pairingHint}</FieldDescription>
				</Field>
				<Button type="submit" disabled={disabled || pairingSecret.trim().length !== 43}>
					{m.signin.connect}
				</Button>
			</FieldGroup>
		</form>
	);
}

/**
 * The whole app is behind this. Nothing renders until an account is linked. With `switching` it is the
 * account menu's chooser instead, over a session that is linked already, and `onCancel` goes back to it.
 */
export function SignInView({
	switching,
	onSignedIn,
	onCancel,
}: {
	switching?: GoogleAccount[];
	onSignedIn: (auth: AuthState) => void;
	onCancel: () => void;
}) {
	const m = useMessages();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	// Undefined until detection answers, so the empty state never renders over a running scan.
	const [browsers, setBrowsers] = useState<BrowserList | undefined>(undefined);
	// The browser whose folder was picked to no effect, which is when the manual way is worth its space.
	const [stillBlocked, setStillBlocked] = useState<string | undefined>(undefined);
	const [sources, setSources] = useState<ExtensionSource[]>([]);
	// Set when the browser just picked holds several accounts or channels: the view asks which one instead.
	const [choices, setChoices] = useState(switching);

	const findAccounts = useCallback(async () => {
		setBrowsers(undefined);
		const found = await window.nixie?.auth.browsers().catch(() => ({ accounts: [], blocked: [] }));
		setBrowsers(found);
		return found;
	}, []);
	useEffect(() => {
		if (!switching) void findAccounts();
	}, [switching, findAccounts]);

	// Read once and follow the pushes, since the reader installs the extension with this screen open.
	useEffect(() => {
		if (!window.nixie) return;
		void window.nixie.auth
			.extensionSources()
			.then(setSources)
			.catch(() => undefined);
		return window.nixie.auth.onExtensionSources(setSources);
	}, []);

	// The browser a sign-in came from signed out: the accounts it offered are no longer anyone's to pick. That
	// can be said before the offer itself is handled here, so the one it named is kept.
	const offered = useRef<string>(undefined);
	const closed = useRef<string>(undefined);
	useEffect(
		() =>
			window.nixie?.auth.onAuthState((next) => {
				if (!next.offer) return;
				closed.current = next.offer;
				// Back has already left it.
				if (offered.current !== next.offer) return;
				offered.current = undefined;
				setChoices(undefined);
				setError(m.main.errors.signInClosed);
			}),
		[m]
	);

	const run = (work?: Promise<AuthState>) => {
		if (!work) return setError(m.signin.onlyInApp);
		setError("");
		setBusy(true);
		const from = offered.current;
		void work
			.then((state) => {
				if (state.status === "choose-account") {
					if (state.offer && state.offer === closed.current) return setError(m.main.errors.signInClosed);
					offered.current = state.offer;
					return setChoices(state.accounts);
				}
				if (state.status !== "authenticated") return setError(m.signin.didNotSignIn);
				onSignedIn(state);
			})
			// Electron wraps a handler's rejection in an English prefix naming the channel, which is not
			// something to show a reader in any language: main already put the message in theirs.
			.catch((reason: Error) =>
				setError(
					from && from === closed.current
						? m.main.errors.signInClosed
						: reason.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "")
				)
			)
			.finally(() => setBusy(false));
	};

	const allow = async (browser: string) => {
		setError("");
		setBusy(true);
		const access = await window.nixie?.auth.allowBrowser(browser).catch(() => "refused" as const);
		setBusy(false);
		if (access === "refused") return setStillBlocked(browser);
		if (access !== "allowed") return;
		setStillBlocked(undefined);
		const found = await findAccounts();
		// The row it was allowed from is gone now, so a browser that holds no session has to say so.
		if (!found?.accounts.some((account) => account.browser === browser)) setError(m.signin.allowedNotSignedIn(browser));
	};

	return (
		<div className="bg-background relative flex h-full">
			{/* No top bar here, so this strip is what keeps the frameless window draggable. */}
			<div className="drag-region absolute inset-x-0 top-0 z-10 h-14" />
			<HeroPanel />
			<main className="flex min-h-0 flex-1">
				<OverlayScroll className="min-w-0 flex-1" viewportClassName="flex items-start justify-center px-6 py-14">
					<div className="my-auto flex w-full max-w-sm flex-col gap-6">
						<div className="flex flex-col gap-3">
							<img src={MARK} alt="" className="size-11 rounded-xl lg:hidden" />
							<h1 className="text-2xl font-bold tracking-tight">{choices ? m.signin.chooseTitle : m.signin.title}</h1>
							<p className="text-muted-foreground text-sm">{choices ? m.signin.chooseIntro : m.signin.intro}</p>
						</div>

						{error && (
							<p className="border-destructive/40 bg-destructive/10 text-destructive rounded-lg border px-3 py-2 text-sm">
								{error}
							</p>
						)}

						{choices ? (
							<div className="flex flex-col gap-3">
								<div className="flex flex-col gap-2">
									{choices.map((account) => (
										<GoogleAccountRow
											key={account.id}
											account={account}
											disabled={busy}
											onSelect={() => run(window.nixie?.auth.chooseAccount(account.id))}
										/>
									))}
								</div>
								<Button
									variant="outline"
									disabled={busy}
									className="self-start"
									onClick={() => {
										if (switching) return onCancel();
										offered.current = undefined;
										setError("");
										setChoices(undefined);
									}}
								>
									{m.signin.back}
								</Button>
							</div>
						) : (
							<>
								{/* Windows Chrome, Edge, Brave and Vivaldi encrypt their cookies in a way only the browser
					    itself can read, so the extension is the primary path there and sits above the disk list,
					    which reaches only Firefox. */}
								{platform === "win32" && (
									<ExtensionBlock
										sources={sources}
										disabled={busy}
										onLink={(installId, pairingSecret) =>
											run(window.nixie?.auth.linkExtension(installId, pairingSecret))
										}
									/>
								)}

								{browsers === undefined ? (
									<div className="flex flex-col gap-2">
										{[0, 1].map((row) => (
											<div key={row} className="border-border flex items-center gap-3 rounded-xl border p-3">
												<Skeleton className="size-8" />
												<div className="flex flex-col gap-1.5">
													<Skeleton className="h-3.5 w-28" />
													<Skeleton className="h-3 w-40" />
												</div>
											</div>
										))}
									</div>
								) : browsers.accounts.length + browsers.blocked.length > 0 ? (
									<div className="flex flex-col items-start gap-3">
										<div className="flex w-full flex-col gap-2">
											{browsers.accounts.map((account) => (
												<AccountRow
													key={`${account.browser}-${account.profile}`}
													account={account}
													disabled={busy}
													onSelect={() => run(window.nixie?.auth.importFromBrowser(account))}
												/>
											))}
											{browsers.blocked.map((blocked) => (
												<BlockedBrowserRow
													key={blocked.browser}
													blocked={blocked}
													disabled={busy}
													onAllow={() => void allow(blocked.browser)}
												/>
											))}
										</div>
										{stillBlocked && <StillBlocked browser={stillBlocked} />}
										{browsers.blocked.length > 0 && (
											<p className="text-muted-foreground text-sm">{m.signin.allowBrowserNote}</p>
										)}
										{browsers.accounts.length > 0 ? (
											<p className="text-muted-foreground text-sm">{m.signin.accountsNote}</p>
										) : (
											<Button variant="outline" size="sm" disabled={busy} onClick={() => void findAccounts()}>
												{m.signin.checkAgain}
											</Button>
										)}
									</div>
								) : (
									<div className="border-border flex flex-col items-start gap-3 rounded-xl border border-dashed p-4">
										<p className="text-muted-foreground text-sm">
											{platform === "win32" ? (
												<>
													{m.signin.noFirefoxBefore}{" "}
													<a
														href="https://music.youtube.com"
														target="_blank"
														rel="noreferrer"
														className="text-foreground underline underline-offset-4"
													>
														music.youtube.com
													</a>{" "}
													{m.signin.noFirefoxAfter}
												</>
											) : (
												<>
													{m.signin.noBrowserBefore}{" "}
													<a
														href="https://music.youtube.com"
														target="_blank"
														rel="noreferrer"
														className="text-foreground underline underline-offset-4"
													>
														music.youtube.com
													</a>{" "}
													{m.signin.noBrowserAfter}
												</>
											)}
										</p>
										<Button variant="outline" size="sm" onClick={() => void findAccounts()}>
											{m.signin.checkAgain}
										</Button>
									</div>
								)}

								{/* Elsewhere the disk read handles every browser, so the extension is the secondary path. */}
								{platform !== "win32" && (
									<ExtensionBlock
										sources={sources}
										disabled={busy}
										onLink={(installId, pairingSecret) =>
											run(window.nixie?.auth.linkExtension(installId, pairingSecret))
										}
									/>
								)}
							</>
						)}

						{/*
						 * The disclaimer belongs on the screen that asks for a Google session, not only on a
						 * settings tab reached later: this is the point at which someone decides whether to hand
						 * their YouTube account to something they may have assumed Google wrote. It closes on the
						 * unofficial interface rather than the trademark, since that is the part carrying real risk
						 * to the account being linked, and it is the one thing no other screen says.
						 */}
						<DiagnosticReport />
						<p className="text-muted-foreground border-border border-t pt-4 text-xs">{m.signin.disclaimer}</p>
					</div>
				</OverlayScroll>
			</main>
		</div>
	);
}

/**
 * What a linked account that holds no Music Premium subscription gets instead of the app. It is a
 * screen of its own rather than an error on the sign-in view, because nothing about the sign-in
 * failed: the session is real and YouTube recognises it, and there is nothing to retry.
 *
 * Signing out is the only action, since it is what leads back to linking a different account. The
 * subscription itself is bought on the web and picked up on the next launch, which is what the second
 * line says rather than offering a "check again" that would be one more thing to press.
 */
export function PremiumRequiredView({ onSignedOut }: { onSignedOut: (auth: AuthState) => void }) {
	const m = useMessages();
	const [busy, setBusy] = useState(false);

	return (
		<div className="bg-background relative flex h-full">
			{/* No top bar here either, so this strip is what keeps the frameless window draggable. */}
			<div className="drag-region absolute inset-x-0 top-0 z-10 h-14" />
			<HeroPanel />
			<main className="flex min-h-0 flex-1">
				<OverlayScroll className="min-w-0 flex-1" viewportClassName="flex items-start justify-center px-6 py-14">
					<div className="my-auto flex w-full max-w-sm flex-col gap-6">
						<div className="flex flex-col gap-3">
							<img src={MARK} alt="" className="size-11 rounded-xl lg:hidden" />
							<h1 className="text-2xl font-bold tracking-tight">{m.signin.premium.title}</h1>
							<p className="text-muted-foreground text-sm">{m.signin.premium.why}</p>
							<p className="text-muted-foreground text-sm">{m.signin.premium.next}</p>
						</div>
						<Button
							variant="outline"
							disabled={busy}
							className="self-start"
							onClick={() => {
								setBusy(true);
								void window.nixie?.auth
									.signOut()
									.then(onSignedOut)
									.finally(() => setBusy(false));
							}}
						>
							{m.signin.premium.signOut}
						</Button>
						<a
							href="https://music.youtube.com"
							target="_blank"
							rel="noreferrer"
							className="text-muted-foreground hover:text-foreground self-start text-sm underline underline-offset-4"
						>
							{m.signin.premium.openYouTubeMusic}
						</a>
						<DiagnosticReport />
					</div>
				</OverlayScroll>
			</main>
		</div>
	);
}

/**
 * What a Mac that refuses Nixie the linked browser gets instead of the app. A session that is not
 * re-read is rotated out from under playback within minutes: the app looks signed in and plays nothing.
 * The way out is that browser's folder, picked in the system panel, which macOS applies at once. The
 * extension reads nothing off disk, so it is the way round for anyone who would rather not allow that.
 */
export function DataAccessView({
	browser,
	onAllowed,
	onUseLink,
}: {
	browser: string;
	onAllowed: (auth: AuthState) => void;
	onUseLink: () => void;
}) {
	const m = useMessages();
	const [busy, setBusy] = useState(false);
	const [stillBlocked, setStillBlocked] = useState(false);

	const allow = async () => {
		const bridge = window.nixie;
		if (!bridge) return;
		setBusy(true);
		try {
			const access = await bridge.auth.allowBrowser(browser);
			if (access === "allowed") return onAllowed(await bridge.auth.state());
			if (access === "refused") setStillBlocked(true);
		} catch {
			setStillBlocked(true);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="bg-background relative flex h-full">
			{/* No top bar here either, so this strip is what keeps the frameless window draggable. */}
			<div className="drag-region absolute inset-x-0 top-0 z-10 h-14" />
			<HeroPanel />
			<main className="flex min-h-0 flex-1">
				<OverlayScroll className="min-w-0 flex-1" viewportClassName="flex items-start justify-center px-6 py-14">
					<div className="my-auto flex w-full max-w-sm flex-col gap-6">
						<div className="flex flex-col gap-3">
							<img src={MARK} alt="" className="size-11 rounded-xl lg:hidden" />
							<h1 className="text-2xl font-bold tracking-tight">{m.signin.dataAccess.title(browser)}</h1>
							<p className="text-muted-foreground text-sm">{m.signin.dataAccess.why(browser)}</p>
							<p className="text-muted-foreground text-sm">{m.signin.dataAccess.how(browser)}</p>
						</div>
						<Button className="self-start" disabled={busy} onClick={() => void allow()}>
							{m.signin.allowBrowser(browser)}
						</Button>
						{stillBlocked && <StillBlocked browser={browser} />}
						<p className="text-muted-foreground text-sm">
							{m.signin.dataAccess.linkBefore}
							<button type="button" onClick={onUseLink} className="text-foreground underline underline-offset-4">
								{m.signin.dataAccess.useLink}
							</button>
							{m.signin.dataAccess.linkAfter}
						</p>
						<DiagnosticReport />
					</div>
				</OverlayScroll>
			</main>
		</div>
	);
}
