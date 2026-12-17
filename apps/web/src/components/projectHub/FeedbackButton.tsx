import { useOwnerWindow } from "../../lib/ownerWindow";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useProjectHubRouteRef } from "../../hooks/useProjectHubRouteKey";
import { Checkbox } from "../ui/checkbox";
import { deliverReviewedFeedback } from "./feedbackDelivery";
import { randomUUID } from "../../lib/utils";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId, FeedbackBrief } from "@t3tools/contracts";
import { feedbackImages, feedbackMarkdown } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ImagePlusIcon } from "lucide-react";
import {
  createContext,
  use,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { uploadFeedbackFrame } from "../../lib/attachmentUploadQueue";
import { useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogPanel,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { useHubDiscovery } from "./hubDiscovery";
import { prepareFrame, type Mark } from "./feedbackFrame";

type Props = { environmentId: EnvironmentId; projectId: ProjectId; threadId: ThreadId | null };
type Flow = { phase: "idle" } | { phase: "editing" | "sending" | "sent" | "failed"; id: string };

export const FeedbackContext = createContext<(target: Props) => void>(() => {});

export function MainFeedbackHost({ children }: { children: ReactNode }) {
  const hub = useProjectHubRouteRef();
  const route = useThreadRouteTarget();
  const activeThread = useQuietThreadShell(route?.kind === "server" ? route.threadRef : null);
  const activeDraftThread = useComposerDraftStore((store) =>
    route?.kind === "draft" ? store.getDraftSession(route.draftId) : null,
  );
  const project = hub ?? activeThread ?? activeDraftThread;
  return (
    <FeedbackHost
      target={
        project && {
          environmentId: project.environmentId,
          projectId: project.projectId,
          threadId: hub ? null : (activeThread?.id ?? null),
        }
      }
    >
      {children}
    </FeedbackHost>
  );
}

function useFeedbackEnabled(target: Props | null) {
  const permitted = useAtomValue(
    serverEnvironment.projectHubFeedback.permissionAtom(target?.environmentId ?? null),
  );
  const { hubs } = useHubDiscovery();
  return (
    permitted &&
    target &&
    hubs.some(
      ({ project }) =>
        project.id === target.projectId && project.environmentId === target.environmentId,
    )
  );
}

export function FeedbackHost({ target, children }: { target: Props | null; children: ReactNode }) {
  const view = useOwnerWindow();
  const enabled = useFeedbackEnabled(target);
  const [review, setReview] = useState<{
    target: Props;
    flow: Exclude<Flow, { phase: "idle" }>;
  } | null>(null);
  const open = (destination: Props) => {
    const id = randomUUID();
    setReview((current) => current ?? { target: destination, flow: { phase: "editing", id } });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register once per window, independent of the number of composers.
  useEffect(() => {
    if (!enabled || !target) return;
    return registerCommands(
      {
        "chat.recordFeedback": (event) => {
          event.preventDefault();
          if (!event.repeat) open(target);
        },
      },
      { view },
    );
  }, [enabled, target, view, open]);
  return (
    <FeedbackContext value={open}>
      {children}
      {review && (
        <Review
          {...review.target}
          flow={review.flow}
          set={(flow) => setReview(flow.phase === "idle" ? null : { ...review, flow })}
        />
      )}
    </FeedbackContext>
  );
}

export function FeedbackButton(props: Props) {
  const gt = useGT();
  const open = use(FeedbackContext);
  if (!useFeedbackEnabled(props)) return null;
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      title={gt`Record for agent`}
      aria-label={gt`Record for agent`}
      onClick={() => open(props)}
    >
      <ImagePlusIcon />
    </Button>
  );
}

function point(event: PointerEvent<HTMLImageElement>) {
  const r = event.currentTarget.getBoundingClientRect();
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  return {
    x: clamp((event.clientX - r.left) / r.width),
    y: clamp((event.clientY - r.top) / r.height),
  };
}

function Review({
  environmentId,
  projectId,
  threadId,
  flow,
  set,
}: Props & { flow: Exclude<Flow, { phase: "idle" }>; set: (s: Flow) => void }) {
  const gt = useGT();
  const threads = useVisibleThreadShells().filter(
    (t) => t.environmentId === environmentId && t.projectId === projectId && !t.archivedAt,
  );
  const [target, choose] = useState(threadId);
  const recipient = threads.find((t) => t.id === target);
  const [fields, edit] = useState({ change: "", notes: "", caption: "", expected: "" });
  const [source, select] = useState<File>();
  const [frame, show] = useState<Awaited<ReturnType<typeof prepareFrame>> & { url: string }>();
  const [marks, mark] = useState<readonly Mark[]>([]);
  const [kind, tool] = useState<Mark["kind"]>("mask");
  const start = useRef<{ x: number; y: number } | null>(null);
  const [badImage, reject] = useState(false);
  const [saving, saveState] = useState(false);
  const [saved, savedAs] = useState("");
  const [saveFailed, failSave] = useState(false);
  const send = useAtomCommand(serverEnvironment.projectHubFeedback, { reportFailure: false });
  const publish = useAtomCommand(serverEnvironment.projectHubArtifactPublish, {
    reportFailure: false,
  });
  const busy = flow.phase === "sending" || saving;
  const sent = flow.phase === "sent";
  const [captionsOnly, setCaptionsOnly] = useState(false);
  const canAttach = !!recipient && feedbackImages(recipient.modelSelection);
  const images = canAttach && !captionsOnly;
  const outline = useRef<HTMLDivElement>(null);
  function update(file: File | undefined, next: readonly Mark[]) {
    show(undefined);
    select(file);
    mark(next);
    reject(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Revoke the object URL and ignore stale canvas encodes on edit or discard.
  useEffect(() => {
    if (!source) return;
    let disposed = false,
      url = "";
    void prepareFrame({ source, marks }).then(
      (result) => {
        if (disposed) return;
        url = URL.createObjectURL(result.file);
        show({ ...result, url });
      },
      () => {
        if (!disposed) reject(true);
      },
    );
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, marks]);
  function finish(event: PointerEvent<HTMLImageElement>) {
    if (outline.current) outline.current.hidden = true;
    const a = start.current,
      b = point(event);
    start.current = null;
    if (busy || sent || !a || marks.length >= 64) return;
    const width = Math.abs(a.x - b.x),
      height = Math.abs(a.y - b.y);
    if (kind !== "pin" && (!width || !height)) return;
    update(source, [
      ...marks,
      kind === "pin"
        ? { kind, ...a, width: 0, height: 0 }
        : { kind, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width, height },
    ]);
  }
  const brief: FeedbackBrief | undefined = frame && {
    ...fields,
    width: frame.width,
    height: frame.height,
    marks,
  };
  const markdown = brief ? feedbackMarkdown(brief, images ? "image" : "caption") : "";
  const artifact = brief ? feedbackMarkdown(brief) : "";
  const ready = !!frame && Object.values(fields).every((t) => t.trim());
  async function deliver() {
    if (!brief || !frame || !recipient || busy || sent) return;
    const input = { brief, projectId, threadId: recipient.id, images, deliveryId: flow.id };
    set({ ...flow, phase: "sending" });
    set(
      await deliverReviewedFeedback(
        input,
        async (payload) => {
          const result = await send({ environmentId, input: payload });
          if (result._tag !== "Success") throw new Error();
          return result.value;
        },
        async () => ({
          attachmentId: await uploadFeedbackFrame(environmentId, frame.file, flow.id),
          sizeBytes: frame.file.size,
        }),
      ),
    );
  }
  async function save() {
    saveState(true);
    const result = await publish({
      environmentId,
      input: {
        projectId,
        slug: "feedback-" + flow.id,
        title: gt`Feedback brief`,
        kind: "markdown",
        content: artifact,
      },
    });
    saveState(false);
    failSave(result._tag !== "Success");
    if (result._tag === "Success") savedAs(artifact);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) set({ phase: "idle" });
      }}
    >
      <DialogPopup
        className="sm:max-w-3xl"
        onPaste={(e) => {
          const file = e.clipboardData.files[0];
          if (file && !busy && !sent) {
            e.preventDefault();
            e.stopPropagation();
            update(file, []);
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!busy && !sent) update(e.dataTransfer.files[0], []);
        }}
      >
        <DialogHeader>
          <DialogTitle>{gt`Record for agent`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <fieldset disabled={busy || sent} className="grid gap-3 text-sm">
            <label className="grid gap-1">
              {gt`Send to`}
              <Select
                value={target}
                onValueChange={choose}
                items={threads.map((t) => ({ value: t.id, label: t.title }))}
                disabled={busy || sent}
              >
                <SelectTrigger aria-label={gt`Send to`}>
                  <SelectValue placeholder={gt`Destination thread`} />
                </SelectTrigger>
                <SelectPopup>
                  {threads.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid content-start gap-2">
                {!source || badImage ? (
                  <label className="grid gap-3 rounded-lg border border-dashed p-5">
                    {gt`Paste, drop or choose a screenshot`}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={(e) => update(e.target.files?.[0], [])}
                    />
                  </label>
                ) : null}
                {badImage && <p role="alert">{gt`Choose a smaller PNG, JPEG or WebP image.`}</p>}
                {frame && (
                  <>
                    <div className="flex flex-wrap gap-1">
                      {(["mask", "pin", "circle"] as const).map((k) => (
                        <Button
                          key={k}
                          type="button"
                          size="xs"
                          variant={kind === k ? "default" : "outline"}
                          onClick={() => tool(k)}
                        >
                          {k === "mask" ? gt`Mask` : k === "pin" ? gt`Pin` : gt`Circle`}
                        </Button>
                      ))}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={!marks.length}
                        onClick={() => update(source, marks.slice(0, -1))}
                      >{gt`Undo`}</Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => update(undefined, [])}
                      >{gt`Remove`}</Button>
                    </div>
                    <div className="relative mx-auto w-fit max-w-full">
                      <img
                        src={frame.url}
                        draggable={false}
                        alt={gt`Reviewed screenshot`}
                        className="mx-auto max-h-80 max-w-full touch-none cursor-crosshair"
                        onPointerDown={(e) => {
                          if (!busy && !sent) {
                            e.currentTarget.setPointerCapture(e.pointerId);
                            start.current = point(e);
                          }
                        }}
                        onPointerMove={(e) => {
                          const a = start.current,
                            box = outline.current;
                          if (!a || !box || kind === "pin") return;
                          const b = point(e);
                          box.hidden = false;
                          Object.assign(box.style, {
                            left: Math.min(a.x, b.x) * 100 + "%",
                            top: Math.min(a.y, b.y) * 100 + "%",
                            width: Math.abs(a.x - b.x) * 100 + "%",
                            height: Math.abs(a.y - b.y) * 100 + "%",
                          });
                        }}
                        onPointerUp={finish}
                        onPointerCancel={() => {
                          if (outline.current) outline.current.hidden = true;
                          start.current = null;
                        }}
                      />
                      <div
                        hidden
                        ref={outline}
                        className={
                          kind === "mask"
                            ? "pointer-events-none absolute bg-black"
                            : "pointer-events-none absolute rounded-full border-2 border-destructive"
                        }
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{gt`Click to pin. Drag to circle or hide sensitive details.`}</p>
                  </>
                )}
              </div>
              <div className="grid content-start gap-2">
                {(["change", "notes", "caption", "expected"] as const).map((k) => {
                  const Field = k === "notes" ? Textarea : Input;
                  const label = {
                    change: gt`Requested change`,
                    notes: gt`Notes`,
                    caption: gt`Screenshot caption`,
                    expected: gt`Expected check`,
                  }[k];
                  return (
                    <label key={k} className="grid gap-1">
                      {label}
                      <Field
                        maxLength={4000}
                        value={fields[k]}
                        onChange={(e) => edit({ ...fields, [k]: e.target.value })}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          </fieldset>
          {markdown && (
            <>
              {canAttach && (
                <label className="mt-2 flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={captionsOnly}
                    disabled={busy || sent}
                    onCheckedChange={(checked) => setCaptionsOnly(checked === true)}
                  />
                  {gt`Message only, with caption`}
                </label>
              )}
              <p className="mt-3 text-sm font-medium">
                {images ? gt`Message and reviewed JPEG` : gt`Message only`}
              </p>
              <pre className="my-2 max-h-48 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap wrap-anywhere">
                {markdown}
              </pre>
            </>
          )}
          <p className="text-xs text-muted-foreground">{gt`Sending starts work in the selected thread. Saving keeps only the text in Hub history.`}</p>
        </DialogPanel>
        <DialogFooter>
          <div className="mr-auto min-w-0 self-center text-sm sm:flex-1">
            <div role="status">
              {saved && saved === artifact && <p>{gt`Saved to Hub`}</p>}
              {sent && <p>{gt`Sent`}</p>}
            </div>
            {saveFailed && <p role="alert">{gt`Could not save the brief.`}</p>}
            {flow.phase === "failed" && (
              <p role="alert">{gt`Check the destination and try again. We’ll check for delivery first.`}</p>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => set({ phase: "idle" })}
          >
            {sent ? gt`Close` : gt`Discard`}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!ready || busy || saved === artifact}
            onClick={() => void save()}
          >{gt`Save to Hub`}</Button>
          <Button
            type="button"
            disabled={!ready || busy || sent || !recipient}
            onClick={() => void deliver()}
          >
            {flow.phase === "sending" ? gt`Sending…` : gt`Send`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
