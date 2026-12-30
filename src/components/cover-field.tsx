import { ImageUp, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useMessages } from "#/lib/i18n";
import {
	centredCrop,
	clampCrop,
	type Crop,
	drawCover,
	drawPreview,
	MAX_ZOOM,
	pictureSize,
	type PlaylistCover,
	readPicture,
	zoomCrop,
} from "#/lib/playlist-cover";
import { cn } from "#/lib/utils";
import { Artwork } from "./media";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
} from "./ui/dialog";
import { FieldDescription } from "./ui/field";
import { Slider } from "./ui/slider";
import { toast } from "./ui/toast";

type Placed = { picture: ImageBitmap; crop: Crop };

/** The cover's row in the edit dialog. It must unmount with that dialog, which is what lets go of the pictures. */
export function CoverField({
	artworkUrl,
	cover,
	onChange,
}: {
	artworkUrl?: string;
	/** Null for the one upstream draws by itself, and undefined where it was left alone. */
	cover: PlaylistCover | null | undefined;
	onChange: (cover: PlaylistCover | null) => void;
}) {
	const m = useMessages();
	const [applied, setApplied] = useState<Placed>();
	const [draft, setDraft] = useState<Placed>();
	const [editing, setEditing] = useState(false);
	const fileRef = useRef<HTMLInputElement>(null);
	const reading = useRef<File>(undefined);
	// A decoded photo is hundreds of megabytes, too much to leave to the garbage collector.
	const pictures = useRef(new Set<ImageBitmap>());

	const release = (picture: ImageBitmap | undefined) => {
		if (!picture) return;
		picture.close();
		pictures.current.delete(picture);
	};

	useEffect(() => {
		const held = pictures.current;
		return () => {
			reading.current = undefined;
			for (const picture of held) picture.close();
			held.clear();
		};
	}, []);

	const pick = async (file: File) => {
		reading.current = file;
		try {
			const picture = await readPicture(file);
			// Another file was picked, or the dialog closed, while this one was being decoded.
			if (reading.current !== file) {
				picture.close();
				return;
			}
			pictures.current.add(picture);
			setDraft({ picture, crop: centredCrop(picture) });
			setEditing(true);
		} catch {
			toast.add({ title: m.menu.coverUnreadable, type: "error" });
		}
	};

	return (
		<div role="group" aria-label={m.menu.cover} className="flex items-center gap-4">
			<Artwork src={cover === null ? undefined : (cover?.preview ?? artworkUrl)} className="size-24" />
			<div className="flex flex-col gap-2">
				<div className="flex gap-2">
					<Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
						<ImageUp data-icon="inline-start" />
						{m.menu.chooseCover}
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={cover === null}
						onClick={() => {
							reading.current = undefined;
							release(applied?.picture);
							setApplied(undefined);
							onChange(null);
						}}
					>
						{m.menu.removeCover}
					</Button>
				</div>
				{/* One cell for both, so the row keeps its size when a picture is picked. */}
				<div className="grid items-center justify-items-start *:col-start-1 *:row-start-1">
					<FieldDescription className={cn(applied && "invisible")}>{m.menu.coverHint}</FieldDescription>
					<Button
						type="button"
						variant="outline"
						size="sm"
						// Buttons transition everything, visibility included, which would draw it over the hint for a moment.
						className={cn(!applied && "invisible transition-none")}
						onClick={() => {
							setDraft(applied);
							setEditing(true);
						}}
					>
						{m.menu.adjustCover}
					</Button>
				</div>
			</div>
			<input
				ref={fileRef}
				type="file"
				accept="image/*"
				hidden
				onChange={(event) => {
					const [file] = event.currentTarget.files ?? [];
					// So the same file can be picked again after a removal.
					event.currentTarget.value = "";
					if (file) void pick(file);
				}}
			/>
			<Dialog
				open={editing}
				onOpenChange={setEditing}
				onOpenChangeComplete={(open) => {
					// Kept until the closing animation ends, since the editor is still drawn from it.
					if (open) return;
					if (draft?.picture !== applied?.picture) release(draft?.picture);
					setDraft(undefined);
				}}
			>
				{/* A nested dialog gets no backdrop of its own unless told to, and the one below would show around it. */}
				<DialogPortal>
					<DialogOverlay forceRender />
				</DialogPortal>
				<DialogContent>
					{draft && (
						<CoverEditor
							placed={draft}
							onApply={(crop) => {
								if (applied?.picture !== draft.picture) release(applied?.picture);
								setApplied({ picture: draft.picture, crop });
								onChange(drawCover(draft.picture, crop));
								setEditing(false);
							}}
						/>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}

function CoverEditor({ placed: { picture, crop: start }, onApply }: { placed: Placed; onApply: (crop: Crop) => void }) {
	const m = useMessages();
	const [crop, setCrop] = useState(start);
	const frameRef = useRef<HTMLDivElement>(null);
	const squareRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const drag = useRef<{ clientX: number; clientY: number; crop: Crop }>(undefined);

	useEffect(() => drawPreview(canvasRef.current!, picture), [picture]);

	useEffect(() => {
		const frame = frameRef.current!;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			// Off macOS the window reads a sideways wheel as history navigation.
			event.stopPropagation();
			if (drag.current) return;
			const { left, top, width } = squareRef.current!.getBoundingClientRect();
			const point = { x: (event.clientX - left) / width, y: (event.clientY - top) / width };
			// A pinch arrives as a wheel with Ctrl held and small deltas. The cap is for a real Ctrl and a mouse wheel.
			const amount = event.ctrlKey ? Math.min(Math.max(event.deltaY / 100, -0.25), 0.25) : event.deltaY / 500;
			setCrop((current) => zoomCrop(picture, current, current.zoom * Math.exp(-amount), point));
		};
		// React registers its own wheel listener as passive, which could not stop the page from zooming.
		frame.addEventListener("wheel", onWheel, { passive: false });
		return () => frame.removeEventListener("wheel", onWheel);
	}, [picture]);

	const nudge = (event: React.KeyboardEvent) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const step = event.shiftKey ? 0.1 : 0.02;
		const x = { ArrowLeft: -step, ArrowRight: step }[event.key] ?? 0;
		const y = { ArrowUp: -step, ArrowDown: step }[event.key] ?? 0;
		if (!x && !y) return;
		event.preventDefault();
		setCrop((current) => clampCrop(picture, { ...current, x: current.x + x, y: current.y + y }));
	};

	const { width, height } = pictureSize(picture);

	return (
		<>
			<DialogHeader>
				<DialogTitle>{m.menu.positionCover}</DialogTitle>
				<DialogDescription id="cover-editor-hint">{m.menu.positionCoverHint}</DialogDescription>
			</DialogHeader>
			<div
				ref={frameRef}
				// The one role under which a screen reader hands the arrow keys over.
				role="application"
				aria-label={m.menu.coverPosition}
				aria-describedby="cover-editor-hint"
				tabIndex={0}
				className="bg-muted focus-visible:ring-ring/50 relative flex h-80 cursor-grab touch-none items-center justify-center overflow-hidden rounded-lg outline-none select-none focus-visible:ring-3 active:cursor-grabbing"
				onKeyDown={nudge}
				onPointerDown={(event) => {
					if (event.button !== 0 || drag.current) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = { clientX: event.clientX, clientY: event.clientY, crop };
				}}
				onPointerMove={(event) => {
					const from = drag.current;
					if (!from || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
					const side = squareRef.current!.getBoundingClientRect().width;
					setCrop(
						clampCrop(picture, {
							x: from.crop.x + (event.clientX - from.clientX) / side,
							y: from.crop.y + (event.clientY - from.clientY) / side,
							zoom: from.crop.zoom,
						})
					);
				}}
				onLostPointerCapture={() => {
					drag.current = undefined;
				}}
			>
				<div ref={squareRef} className="relative size-72">
					<canvas
						ref={canvasRef}
						className="absolute top-0 left-0 origin-top-left bg-white will-change-transform"
						style={{
							width: `${width * 100}%`,
							height: `${height * 100}%`,
							transform: `translate(${(crop.x / width) * 100}%, ${(crop.y / height) * 100}%) scale(${crop.zoom})`,
						}}
					/>
					{/* The shadow dims what stays out of the cover, up to the edge of the frame. */}
					<div className="absolute inset-0 shadow-[0_0_0_100vmax_rgb(0_0_0/55%)] ring-1 ring-white/70" />
				</div>
			</div>
			<div className="flex items-center gap-3">
				<span id="cover-zoom-label">{m.menu.zoom}</span>
				<Slider
					aria-labelledby="cover-zoom-label"
					// The default track is the dialog's own colour in the dark theme.
					className="[&_[data-slot=slider-track]]:bg-border flex-1"
					value={[crop.zoom]}
					min={1}
					max={MAX_ZOOM}
					step={0.01}
					onValueChange={(value) => {
						const [zoom = 1] = Array.isArray(value) ? value : [value];
						setCrop((current) => zoomCrop(picture, current, zoom));
					}}
				/>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={m.menu.resetCover}
					onClick={() => setCrop(centredCrop(picture))}
				>
					<RotateCcw />
				</Button>
			</div>
			<DialogFooter>
				<DialogClose render={<Button type="button" variant="ghost" />}>{m.common.cancel}</DialogClose>
				<Button type="button" onClick={() => onApply(crop)}>
					{m.menu.applyCover}
				</Button>
			</DialogFooter>
		</>
	);
}
